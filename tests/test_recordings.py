"""Voice recording feature: sink, guards, transcription helpers, DB and API."""

from __future__ import annotations

import asyncio
import wave
from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from app.api import deps
from app.api.routers import auth
from app.api.routers import recordings as recordings_router_module
from app.core.services.music import MusicService, MusicServiceError
from app.core.services.recorder import (
    PCM_RATE,
    RecorderService,
    RecordingError,
    RecordingSession,
    format_transcript_srt,
    format_transcript_txt,
    wav_to_whisper_array,
)
from tests.test_api_integration import GUILD_ID, USER_ID, StubBot, StubGuild, StubPlayer

# --- wav -> whisper array ---


def _write_test_wav(path: Path, frames: int) -> None:
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(PCM_RATE)
        wf.writeframes(b"\x00\x01\x00\x00" * frames)


async def test_wav_to_whisper_array_downmixes_to_mono_16k(tmp_path: Path) -> None:
    path = tmp_path / "speaker.wav"
    _write_test_wav(path, PCM_RATE)  # one second of stereo s16le
    audio = wav_to_whisper_array(path)
    assert audio.dtype.name == "float32"
    # 1 second of 48kHz stereo becomes 1 second of 16kHz mono.
    assert len(audio) == pytest.approx(16000, rel=0.01)


async def test_wav_to_whisper_array_of_empty_file(tmp_path: Path) -> None:
    path = tmp_path / "empty.wav"
    _write_test_wav(path, 0)
    assert len(wav_to_whisper_array(path)) == 0


# --- transcript formatters ---


def test_format_transcript_txt_orders_and_labels() -> None:
    segments = [
        {"user_id": 1, "username": "Alice", "offset_s": 65.0, "duration_s": 2.0, "text": "hi"},
        {"user_id": 2, "username": "", "offset_s": 3700.5, "duration_s": 1.0, "text": "hey"},
    ]
    text = format_transcript_txt(segments, {})
    assert "[00:01:05] Alice: hi" in text
    assert "[01:01:40] user 2: hey" in text


def test_format_transcript_srt_blocks() -> None:
    segments = [
        {"user_id": 1, "username": "Alice", "offset_s": 1.0, "duration_s": 2.0, "text": "hi"},
        {"user_id": 1, "username": "Alice", "offset_s": 4.0, "duration_s": 2.0, "text": "bye"},
    ]
    srt = format_transcript_srt(segments, {})
    assert srt.splitlines()[0] == "1"
    assert "00:00:01,000 --> 00:00:03,000" in srt
    assert "Alice: hi" in srt and "Alice: bye" in srt
    assert srt.rstrip().endswith("Alice: bye")


# --- DAVE (E2EE) frame unwrap ---


class _FakeDAVE:
    def __init__(self, *, ready=True, fail=False, active=True):
        import davey

        self.ready = ready
        self.status = davey.SessionStatus.active if active else davey.SessionStatus.pending
        self.calls = []
        self._fail = fail

    def decrypt(self, user_id, media_type, packet):
        self.calls.append((user_id, media_type, packet))
        if self._fail:
            raise RuntimeError("boom")
        return b"PLAIN"


def _fake_decoder(session, version, cached_id=None, ssrc_map=None):
    from types import SimpleNamespace as NS

    sink = NS(
        voice_client=NS(
            _connection=NS(dave_session=session, dave_protocol_version=version),
            _get_id_from_ssrc=lambda s: (ssrc_map or {}).get(s),
        )
    )
    return NS(sink=sink, _cached_id=cached_id, ssrc=2967)


def test_dave_decrypt_unwraps_frame_with_resolved_sender() -> None:
    import davey

    import app.core.services.recorder as rec

    session = _FakeDAVE()
    dec = _fake_decoder(session, version=1, ssrc_map={2967: 42})
    packet = SimpleNamespace(decrypted_data=b"CIPHER")

    rec._dave_decrypt_frame(dec, packet)
    assert packet.decrypted_data == b"PLAIN"
    assert session.calls == [(42, davey.MediaType.audio, b"CIPHER")]
    assert dec._cached_id == 42


def test_dave_decrypt_noops_without_session() -> None:
    import app.core.services.recorder as rec

    dec = _fake_decoder(None, version=0)
    packet = SimpleNamespace(decrypted_data=b"CIPHER")
    rec._dave_decrypt_frame(dec, packet)
    assert packet.decrypted_data == b"CIPHER"

    dec = _fake_decoder(_FakeDAVE(ready=False), version=1)
    rec._dave_decrypt_frame(dec, packet)
    assert packet.decrypted_data == b"CIPHER"

    # davey 0.1.6 keeps ready=False on active sessions: the gate is status.
    dec = _fake_decoder(_FakeDAVE(ready=False), version=1, ssrc_map={2967: 42})
    packet = SimpleNamespace(decrypted_data=b"CIPHER")
    rec._dave_decrypt_frame(dec, packet)
    assert packet.decrypted_data == b"PLAIN"

    dec = _fake_decoder(_FakeDAVE(active=False), version=1)
    packet = SimpleNamespace(decrypted_data=b"CIPHER")
    rec._dave_decrypt_frame(dec, packet)
    assert packet.decrypted_data == b"CIPHER"


def test_dave_decrypt_noops_for_unmapped_ssrc() -> None:
    import app.core.services.recorder as rec

    session = _FakeDAVE()
    dec = _fake_decoder(session, version=1, ssrc_map={})
    packet = SimpleNamespace(decrypted_data=b"CIPHER")
    rec._dave_decrypt_frame(dec, packet)
    assert packet.decrypted_data == b"CIPHER"
    assert session.calls == []


# --- SpeakerSink ---


def _fake_voice_data(pcm: bytes) -> SimpleNamespace:
    return SimpleNamespace(pcm=pcm)


def _fake_user(user_id: int, *, bot: bool = False) -> SimpleNamespace:
    return SimpleNamespace(id=user_id, bot=bot, display_name=f"u{user_id}")


def _make_sink(tmp_path: Path):
    # voice_recv is only importable with discord installed; the sink class
    # itself is defined conditionally.
    from app.core.services.recorder import SpeakerSink

    return SpeakerSink(tmp_path)


def test_speaker_sink_writes_per_user_wav_and_skips_bots(tmp_path: Path) -> None:
    sink = _make_sink(tmp_path)
    # One stereo s16le frame is 4 bytes.
    sink.write(_fake_user(1), _fake_voice_data(b"\x00\x00\x00\x00" * 100))
    sink.write(_fake_user(2), _fake_voice_data(b"\x00\x00\x00\x00" * 50))
    sink.write(_fake_user(3, bot=True), _fake_voice_data(b"\x00\x00\x00\x00" * 999))
    sink.write(_fake_user(1), _fake_voice_data(b"\x00\x00\x00\x00" * 70))
    sink.cleanup()
    files = sorted(tmp_path.glob("*.wav"))
    assert [f.name for f in files] == ["1.wav", "2.wav"]
    with wave.open(str(tmp_path / "1.wav"), "rb") as wf:
        # Voice is recorded as mono (1 channel) to cut disk usage in half
        assert wf.getnchannels() == 1 and wf.getframerate() == PCM_RATE
        assert wf.getnframes() == 170
    assert sink._users == {1: "u1", 2: "u2"}
    # The bot never enters the roster or the offsets.
    assert 3 not in sink._first_offset


def test_speaker_sink_records_bots_when_enabled(tmp_path: Path) -> None:
    from app.core.services.recorder import SpeakerSink

    sink = SpeakerSink(tmp_path, record_bots=True)
    sink.write(_fake_user(1), _fake_voice_data(b"\x00\x00\x00\x00" * 10))
    sink.write(_fake_user(2, bot=True), _fake_voice_data(b"\x00\x00\x00\x00" * 20))
    sink.cleanup()
    files = sorted(tmp_path.glob("*.wav"))
    assert [f.name for f in files] == ["1.wav", "2.wav"]
    assert sink._users[2] == "u2"


def test_speaker_sink_records_first_packet_offset(tmp_path: Path) -> None:
    import time

    sink = _make_sink(tmp_path)
    sink.write(_fake_user(1), _fake_voice_data(b""))
    time.sleep(0.05)
    sink.write(_fake_user(2), _fake_voice_data(b""))
    sink.cleanup()
    assert sink._first_offset[2] >= sink._first_offset[1] + 0.04


def test_speaker_sink_records_timeline_for_start_delay_and_pauses(tmp_path: Path) -> None:
    import json
    import time
    import wave

    sink = _make_sink(tmp_path)
    time.sleep(0.08)
    # 20ms stereo 48kHz frame = 960 stereo samples * 4 bytes
    pcm = b"\x01\x00\x01\x00" * 960
    sink.write(_fake_user(1), _fake_voice_data(pcm))
    time.sleep(0.08)
    sink.write(_fake_user(1), _fake_voice_data(pcm))
    sink.cleanup()

    # Compact WAV stores only actual speech frames (no silence bloat)
    with wave.open(str(tmp_path / "1.wav"), "rb") as wf:
        assert wf.getnframes() == 1920

    # timeline.json preserves exact wall-clock offsets for each utterance
    tl = json.loads((tmp_path / "timeline.json").read_text(encoding="utf-8"))
    assert len(tl["1"]) == 2
    assert tl["1"][0][0] >= 0.07
    assert tl["1"][0][1] == 0 and tl["1"][0][2] == 960
    assert tl["1"][1][0] >= tl["1"][0][0] + 0.07
    assert tl["1"][1][1] == 960 and tl["1"][1][2] == 960


# --- RecorderService guards ---


def _service(db, config) -> RecorderService:
    bot = SimpleNamespace(get_guild=lambda gid: None, music=None)
    return RecorderService(bot, db, config)


async def test_recorder_start_refuses_double_session(db, config) -> None:
    recorder = _service(db, config)
    recorder.sessions[GUILD_ID] = SimpleNamespace(recording_id=1)
    with pytest.raises(RecordingError):
        await recorder.start(GUILD_ID, 123, USER_ID)


async def test_recorder_stop_without_session(db, config) -> None:
    recorder = _service(db, config)
    with pytest.raises(RecordingError):
        await recorder.stop(GUILD_ID)


async def test_music_connect_refuses_while_recording(db, config) -> None:
    service = MusicService(None, db, config)
    service.get_guild = lambda gid: SimpleNamespace(get_channel=lambda cid: None)  # type: ignore[method-assign]
    service.recorder = SimpleNamespace(is_recording=lambda gid: True, exclusive=lambda: True)
    with pytest.raises(MusicServiceError, match="recording"):
        await service.connect(GUILD_ID, 1, USER_ID)


async def test_music_connect_allowed_with_dedicated_recorder(db, config) -> None:
    """A dedicated recorder bot owns its voice session: music joins freely."""
    service = MusicService(None, db, config)
    service.get_guild = lambda gid: SimpleNamespace(get_channel=lambda cid: None)  # type: ignore[method-assign]
    service.recorder = SimpleNamespace(is_recording=lambda gid: True, exclusive=lambda: False)
    # Reaches the "Voice channel not found." check — i.e. past the guard.
    with pytest.raises(MusicServiceError, match="channel"):
        await service.connect(GUILD_ID, 1, USER_ID)


def test_recorder_exclusive_depends_on_token(config) -> None:
    from dataclasses import replace

    assert RecorderService(None, None, config).exclusive()
    dedicated = replace(config, recorder_bot_token="second-token")
    assert not RecorderService(None, None, dedicated).exclusive()


async def test_recording_watch_auto_stops_on_max_duration(db, config, monkeypatch) -> None:
    import time
    from unittest.mock import AsyncMock

    recorder = _service(db, config)
    recorder.stop = AsyncMock()
    recorder.notify = AsyncMock()

    session = RecordingSession(
        recording_id=1,
        guild_id=GUILD_ID,
        channel_id=123,
        started_by=USER_ID,
        vc=SimpleNamespace(is_connected=lambda: True, _reader=None, _connection=None),
        started_at=time.monotonic() - (7 * 3600),
    )

    async def fast_sleep(_: float) -> None:
        pass

    monkeypatch.setattr(asyncio, "sleep", fast_sleep)

    await recorder._watch(session)
    recorder.stop.assert_awaited_once_with(GUILD_ID)
    recorder.notify.assert_awaited_once()


# --- transcription queue ---


async def test_transcription_queue_processes_fifo(db, config) -> None:
    """Concurrent stops must not run whisper concurrently: one worker, FIFO."""
    recorder = _service(db, config)
    order: list[int] = []

    async def fake_transcribe(session) -> None:
        order.append(session.recording_id)
        await db.update_recording_status(session.recording_id, "done")

    recorder._transcribe = fake_transcribe  # type: ignore[method-assign]
    sessions = []
    for _ in range(3):
        row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
        await db.update_recording_status(row["id"], "queued")
        session = RecordingSession(
            recording_id=row["id"], guild_id=GUILD_ID, channel_id=999, started_by=USER_ID
        )
        sessions.append(session)
        recorder._enqueue(session)
    await asyncio.wait_for(recorder._queue.join(), timeout=5)
    recorder._worker_task.cancel()
    assert order == [s.recording_id for s in sessions]
    statuses = [(await db.get_recording(s.recording_id, GUILD_ID))["status"] for s in sessions]
    assert statuses == ["done", "done", "done"]


async def test_transcribe_cleans_dave_dumps_and_marks_done(db, config) -> None:
    from unittest.mock import AsyncMock

    recorder = _service(db, config)
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "test-rec")
    rid = row["id"]

    rec_dir = Path(config.recordings_dir) / str(GUILD_ID) / str(rid)
    rec_dir.mkdir(parents=True, exist_ok=True)
    dave_file = rec_dir / "dave_pre_1234.bin"
    dave_file.write_bytes(b"temp debug dump")

    recorder._get_model = AsyncMock()
    recorder.notify = AsyncMock()

    session = RecordingSession(recording_id=rid, guild_id=GUILD_ID, channel_id=999, started_by=USER_ID)
    await recorder._transcribe(session)

    saved = await db.get_recording(rid, GUILD_ID)
    assert saved["status"] == "done"
    assert not dave_file.exists()


async def test_fail_stale_recordings_cleans_after_restart(db, config) -> None:
    live = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    queued = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    await db.update_recording_status(queued["id"], "queued")
    done = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    await db.update_recording_status(done["id"], "done")
    n = await db.fail_stale_recordings()
    assert n == 2
    assert (await db.get_recording(live["id"], GUILD_ID))["status"] == "failed"
    assert (await db.get_recording(queued["id"], GUILD_ID))["status"] == "failed"
    assert (await db.get_recording(done["id"], GUILD_ID))["status"] == "done"


# --- DB roundtrip ---


async def test_recording_db_roundtrip(db, config) -> None:
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    rid = row["id"]
    assert row["status"] == "recording" and row["ended_at"] is None
    await db.update_recording_status(rid, "transcribing")
    got = await db.get_recording(rid, GUILD_ID)
    assert got["status"] == "transcribing" and got["ended_at"] is not None
    await db.add_recording_segments(
        rid,
        [
            {"user_id": 1, "username": "Alice", "offset_s": 3.2, "duration_s": 1.0, "text": "hello"},
            {"user_id": 2, "username": "Bob", "offset_s": 1.0, "duration_s": 0.5, "text": "ey"},
        ],
    )
    segments = await db.get_segments(rid)
    # Ordered by offset, not insertion order.
    assert [s["username"] for s in segments] == ["Bob", "Alice"]
    listed, total = await db.list_voice_recordings(GUILD_ID)
    assert rid in [r["id"] for r in listed] and total == 1
    assert await db.delete_recording(rid, GUILD_ID)
    assert await db.get_recording(rid, GUILD_ID) is None
    assert await db.get_segments(rid) == []


async def test_get_recording_is_scoped_to_guild(db, config) -> None:
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    assert await db.get_recording(row["id"], GUILD_ID + 1) is None
    assert not await db.delete_recording(row["id"], GUILD_ID + 1)


# --- API contract ---


@pytest.fixture
async def recordings_api(config, db) -> AsyncIterator[httpx.AsyncClient]:
    service = MusicService(None, db, config)
    guild = StubGuild(StubPlayer())
    # bot_section_available inspects the bot's guild permissions.
    guild.me = SimpleNamespace(
        guild_permissions=SimpleNamespace(
            connect=True,
            speak=True,
            view_channel=True,
            send_messages=True,
            moderate_members=False,
            kick_members=False,
            ban_members=False,
        )
    )
    bot = StubBot(guild)
    service.bot = bot

    app = FastAPI()
    app.state.config = config
    app.state.db = db
    app.state.music = service
    app.state.bot = bot
    app.state.oauth = SimpleNamespace()
    app.include_router(recordings_router_module.router)
    app.include_router(auth.router)

    token = await deps.create_session(
        db,
        {"access_token": "at", "refresh_token": "rt"},
        {"id": str(USER_ID), "username": "tester", "global_name": "Tester"},
    )
    session_id = deps.hash_token(token)
    deps.set_access_mock(session_id, GUILD_ID, "owner")
    transport = httpx.ASGITransport(app=app)
    client = httpx.AsyncClient(
        transport=transport, base_url="http://test", cookies={deps.SESSION_COOKIE: token}
    )
    try:
        yield client
    finally:
        await client.aclose()
        deps.set_access_mock(session_id, GUILD_ID, None)
        deps._member_cache.clear()


async def test_recordings_list_and_404_contract(recordings_api, db) -> None:
    client = recordings_api
    empty = (await client.get(f"/api/guilds/{GUILD_ID}/recordings")).json()
    assert empty == {"recordings": [], "total": 0}
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    listing = (await client.get(f"/api/guilds/{GUILD_ID}/recordings")).json()
    assert listing["recordings"][0]["id"] == row["id"]
    assert listing["recordings"][0]["status"] == "recording" and listing["total"] == 1
    # Other-guild and unknown ids answer 404, never leak.
    r = await client.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id'] + 1}")
    assert r.status_code == 404
    r = await client.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/transcript")
    assert r.status_code == 200 and r.json() == []
    r = await client.delete(f"/api/guilds/{GUILD_ID}/recordings/{row['id'] + 5}")
    assert r.status_code == 404


async def test_transcript_words_format(recordings_api, db) -> None:
    """fmt=words flattens all speakers' words into one time-sorted timeline."""
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    await db.add_recording_segments(
        row["id"],
        [
            {
                "user_id": 1,
                "username": "Alice",
                "offset_s": 10.0,
                "duration_s": 2.0,
                "text": "hi there",
                "words": [
                    {"w": "hi", "start": 10.0, "end": 10.4},
                    {"w": "there", "start": 10.5, "end": 11.0},
                ],
            },
            {
                "user_id": 2,
                "username": "Bob",
                "offset_s": 2.0,
                "duration_s": 1.0,
                "text": "yo",
                "words": [{"w": "yo", "start": 2.0, "end": 2.3}],
            },
        ],
    )
    words = (
        await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/transcript?fmt=words")
    ).json()
    # Sorted by time across speakers, each word carries its speaker.
    assert [w["w"] for w in words] == ["yo", "hi", "there"]
    assert words[0]["username"] == "Bob" and words[1]["username"] == "Alice"
    assert words[1]["start"] == 10.0
    # Default format stays segments-with-nested-words.
    segs = (await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/transcript")).json()
    assert segs[0]["text"] == "yo" and len(segs[0]["words"]) == 1


async def test_recording_download_formats(recordings_api, db) -> None:
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    await db.add_recording_segments(
        row["id"],
        [
            {"user_id": 1, "username": "Alice", "offset_s": 2.0, "duration_s": 1.0, "text": "hello"},
        ],
    )
    txt = await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/download")
    assert txt.status_code == 200 and "Alice: hello" in txt.text
    srt = await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/download?fmt=srt")
    assert "00:00:02,000" in srt.text


async def test_recording_delete_by_non_starter_is_403(recordings_api, db) -> None:
    row = await db.add_voice_recording(GUILD_ID, 999, started_by=USER_ID + 7, title="tavern")
    r = await recordings_api.delete(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}")
    assert r.status_code == 403


async def test_transcript_and_download_prefer_filesystem_bundle(recordings_api, db, config) -> None:
    """When transcript files exist on disk, API serves them directly."""
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "tavern")
    rec_dir = Path(config.recordings_dir) / str(GUILD_ID) / str(row["id"])
    rec_dir.mkdir(parents=True, exist_ok=True)

    json_payload = {
        "recording_id": row["id"],
        "guild_id": GUILD_ID,
        "segments": [
            {
                "user_id": 42,
                "username": "DiskUser",
                "offset_s": 5.0,
                "duration_s": 1.5,
                "text": "served from disk",
                "words": [
                    {"w": "served", "start": 5.0, "end": 5.5},
                    {"w": "from", "start": 5.5, "end": 5.8},
                    {"w": "disk", "start": 5.8, "end": 6.5},
                ],
            }
        ],
    }
    import json

    (rec_dir / "transcript.json").write_text(json.dumps(json_payload), encoding="utf-8")
    (rec_dir / "transcript.txt").write_text("[00:00:05] DiskUser: served from disk\n", encoding="utf-8")
    (rec_dir / "transcript.srt").write_text(
        "1\n00:00:05,000 --> 00:00:06,500\nDiskUser: served from disk\n\n", encoding="utf-8"
    )

    # DB has no segments - everything comes from disk bundle
    segs = (await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/transcript")).json()
    assert len(segs) == 1
    assert segs[0]["text"] == "served from disk"
    assert segs[0]["username"] == "DiskUser"

    words = (
        await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/transcript?fmt=words")
    ).json()
    assert [w["w"] for w in words] == ["served", "from", "disk"]
    assert words[0]["username"] == "DiskUser"

    txt = await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/download?fmt=txt")
    assert txt.status_code == 200 and "DiskUser: served from disk" in txt.text

    srt = await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{row['id']}/download?fmt=srt")
    assert srt.status_code == 200 and "00:00:05,000 --> 00:00:06,500" in srt.text


def test_speaker_sink_creates_chunks_on_speech_gaps(tmp_path: Path) -> None:
    import json
    import time

    from app.core.services.recorder import SpeakerSink

    sink = SpeakerSink(tmp_path, gap_threshold=0.1)
    u1 = _fake_user(1)

    # First speech chunk
    sink.write(u1, _fake_voice_data(b"\x00\x00\x00\x00" * 50))
    time.sleep(0.15)  # gap > gap_threshold (0.1s)
    # Second speech chunk after gap
    sink.write(u1, _fake_voice_data(b"\x00\x00\x00\x00" * 30))
    sink.cleanup()

    # Master file remains compact (only the 80 speech frames)
    with wave.open(str(tmp_path / "1.wav"), "rb") as wf:
        total_frames = wf.getnframes()
        assert total_frames == 80

    # Chunks metadata has 2 chunks pointing into the compact master WAV
    chunks_file = tmp_path / "chunks.json"
    assert chunks_file.is_file()
    meta = json.loads(chunks_file.read_text(encoding="utf-8"))
    assert len(meta) == 2
    assert meta[0]["chunk_index"] == 0 and meta[0]["user_id"] == 1
    assert meta[1]["chunk_index"] == 1 and meta[1]["user_id"] == 1
    assert meta[1]["offset_start"] > meta[0]["offset_end"]
    assert meta[1]["frame_offset"] + meta[1]["frame_count"] == total_frames


async def test_recording_api_full_crud_and_retranscribe(recordings_api, db, config) -> None:
    # 1. Update metadata
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "Old Title", prompt="old prompt")
    rid = row["id"]

    patch_res = await recordings_api.patch(
        f"/api/guilds/{GUILD_ID}/recordings/{rid}",
        json={"title": "New Meeting Title", "prompt": "IT, Whisper, Docker"},
    )
    assert patch_res.status_code == 200
    updated = patch_res.json()
    assert updated["title"] == "New Meeting Title"
    assert updated["prompt"] == "IT, Whisper, Docker"

    # 2. Download JSON format
    rec_dir = Path(config.recordings_dir) / str(GUILD_ID) / str(rid)
    rec_dir.mkdir(parents=True, exist_ok=True)
    (rec_dir / "transcript.json").write_text('{"segments": []}', encoding="utf-8")

    json_dl = await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{rid}/download?fmt=json")
    assert json_dl.status_code == 200
    assert json_dl.headers["content-type"] == "application/json"


async def test_recording_audio_rejects_path_traversal(recordings_api, db, config) -> None:
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "Test")
    rid = row["id"]
    res = await recordings_api.get(f"/api/guilds/{GUILD_ID}/recordings/{rid}/audio?user_id=../secret")
    assert res.status_code == 400
    assert res.json()["detail"] == "Invalid user_id parameter"


def test_clean_token_strips_control_characters_and_quotes() -> None:
    from app.core.config import _clean_token

    dirty = '  "MTU3MDA1NDAw.GejQ2K\r\n\t\x00\x1b"  '
    cleaned = _clean_token(dirty)
    assert cleaned == "MTU3MDA1NDAw.GejQ2K"
    assert "\r" not in cleaned
    assert "\n" not in cleaned
    assert '"' not in cleaned
    assert "'" not in cleaned


async def test_wav_to_whisper_array_handles_mono_wav(tmp_path: Path) -> None:
    path = tmp_path / "mono.wav"
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(PCM_RATE)
        wf.writeframes(b"\x00\x01" * PCM_RATE)  # 1 second of mono s16le
    audio = wav_to_whisper_array(path)
    assert audio.dtype.name == "float32"
    assert len(audio) == pytest.approx(16000, rel=0.01)


async def test_recording_start_rejects_when_disk_space_too_low(db, config, monkeypatch) -> None:
    import shutil
    from unittest.mock import MagicMock

    recorder = _service(db, config)
    fake_usage = MagicMock(total=100 * 1024 * 1024 * 1024, free=50 * 1024 * 1024)
    monkeypatch.setattr(shutil, "disk_usage", lambda _: fake_usage)

    with pytest.raises(RecordingError, match="Insufficient disk space"):
        await recorder.start(GUILD_ID, 999, USER_ID)


async def test_replace_recording_segments_in_range(db) -> None:
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "Test Range")
    rid = row["id"]
    await db.add_recording_segments(
        rid,
        [
            {"user_id": 1, "username": "Alice", "offset_s": 0.0, "duration_s": 4.0, "text": "intro"},
            {"user_id": 1, "username": "Alice", "offset_s": 5.0, "duration_s": 3.0, "text": "bad speech"},
            {"user_id": 1, "username": "Alice", "offset_s": 12.0, "duration_s": 3.0, "text": "outro"},
        ],
    )
    # Replace the middle segment in range 4.5s to 9.0s
    await db.replace_recording_segments_in_range(
        recording_id=rid,
        start_s=4.5,
        end_s=9.0,
        new_segments=[
            {
                "user_id": 1,
                "username": "Alice",
                "offset_s": 5.2,
                "duration_s": 2.5,
                "text": "corrected speech",
            }
        ],
    )
    segments = await db.get_segments(rid)
    assert len(segments) == 3
    texts = [s["text"] for s in segments]
    assert texts == ["intro", "corrected speech", "outro"]
    assert segments[1]["offset_s"] == 5.2


async def test_retranscribe_range_api_and_service(recordings_api, db, config, tmp_path: Path) -> None:
    recorder = _service(db, config)
    recordings_api._transport.app.state.music.recorder = recorder
    row = await db.add_voice_recording(GUILD_ID, 999, USER_ID, "Test Retranscribe Range")
    rid = row["id"]
    await db.update_recording_status(rid, "done")
    rec_dir = Path(config.recordings_dir) / str(GUILD_ID) / str(rid)
    rec_dir.mkdir(parents=True, exist_ok=True)

    # 1. Validation errors
    res_bad = await recordings_api.post(
        f"/api/guilds/{GUILD_ID}/recordings/{rid}/retranscribe-range",
        json={"start_s": 10.0, "end_s": 5.0},
    )
    assert res_bad.status_code == 400
    assert "End time must be greater than start time" in res_bad.json()["detail"]

    # 2. Missing audio files
    res_no_audio = await recordings_api.post(
        f"/api/guilds/{GUILD_ID}/recordings/{rid}/retranscribe-range",
        json={"start_s": 0.0, "end_s": 5.0},
    )
    assert res_no_audio.status_code == 400
    assert "No audio files found" in res_no_audio.json()["detail"]

    # 3. Create dummy 1.wav file (mono 48kHz s16le, 2 seconds)
    wav_path = rec_dir / "1.wav"
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(PCM_RATE)
        wf.writeframes(b"\x00\x01" * (PCM_RATE * 2))

    # Mock Whisper model
    class DummySegment:
        start = 0.5
        end = 1.5
        text = "range recognized text"
        no_speech_prob = 0.0
        words = []

    class DummyModel:
        def detect_language(self, audio):
            return "en", 0.99, [("en", 0.99)]

        def transcribe(self, *args, **kwargs):
            return [DummySegment()], None

    recorder._model = DummyModel()
    # Execute retranscribe_range on service directly
    res_segs = await recorder.retranscribe_range(
        recording_id=rid,
        guild_id=GUILD_ID,
        start_s=0.0,
        end_s=2.0,
        user_id=1,
        language="en",
    )
    assert len(res_segs) == 1
    assert res_segs[0]["text"] == "range recognized text"
    assert res_segs[0]["offset_s"] == 0.5

    # Check files updated on disk
    assert (rec_dir / "transcript.json").is_file()
    assert (rec_dir / "transcript.txt").is_file()
    assert "range recognized text" in (rec_dir / "transcript.txt").read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_transcribe_aborts_cleanly_when_recording_cancelled(db, tmp_path):
    from types import SimpleNamespace

    from app.core.services.recorder import RecorderService, RecordingSession

    config = SimpleNamespace(
        recordings_dir=str(tmp_path),
        transcribe_model="tiny",
        transcribe_language="auto",
        transcribe_threads=1,
        recorder_bot_token="",
    )
    svc = RecorderService(bot=None, db=db, config=config)

    row = await db.add_voice_recording(100, 200, 300, "voice")
    rec_id = row["id"]
    session = RecordingSession(
        recording_id=rec_id,
        guild_id=100,
        channel_id=200,
        started_by=300,
    )

    # Simulate deleting the recording while queued/transcribing
    svc.cancel_recording(rec_id)
    await db.delete_recording(rec_id, 100)

    await svc._transcribe(session)

    # Cancelled transcription must not recreate directory, segments, or notifications
    assert not (tmp_path / "100" / str(rec_id)).exists()
    assert await db.get_recording(rec_id, 100) is None
    assert await db.list_notifications(10) == []
