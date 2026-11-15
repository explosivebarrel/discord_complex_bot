import { useState } from "react";
import { useParams } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  IconButton,
  InputLabel,
  List,
  ListItem,
  ListItemText,
  MenuItem,
  Select,
  TextField,
  Typography,
} from "@mui/material";
import { IconMic as Mic, IconTune as Tune } from "../components/icons";
import {
  useDeleteRecording,
  useRecordingTranscript,
  useRecordings,
  useRetranscribeRange,
} from "../queries";
import { useAuth } from "../useAuth";
import { AppShell } from "../components/AppShell";
import { CardSkeleton } from "../components/Skeletons";
import type { TranscriptWord, VoiceRecordingInfo } from "../api";

function timeAgo(iso: string): string {
  // SQLite stores naive UTC; the api returns it without a zone suffix.
  const then = new Date(iso.endsWith("Z") ? iso : `${iso}Z`).getTime();
  const diff = Math.max(0, Date.now() - then);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

const STATUS_CHIP: Record<VoiceRecordingInfo["status"], { label: string; color: string }> = {
  recording: { label: "Recording", color: "error.main" },
  queued: { label: "Queued", color: "text.secondary" },
  transcribing: { label: "Transcribing…", color: "warning.main" },
  done: { label: "Ready", color: "success.main" },
  failed: { label: "Failed", color: "text.disabled" },
};

function stamp(seconds: number): string {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function WordSpan({ word }: { word: TranscriptWord }) {
  return (
    <Typography
      component="span"
      variant="body2"
      sx={{ display: "inline", color: "text.primary", cursor: "default" }}
      title={`${stamp(word.start)} – ${stamp(word.end)}`}
    >
      {word.w}{" "}
    </Typography>
  );
}

function RetranscribeRangeModal({
  open,
  onClose,
  guildId,
  recordingId,
  initialStart = 0,
  initialEnd = 10,
  initialUserId = null,
  speakers = [],
}: {
  open: boolean;
  onClose: () => void;
  guildId: string;
  recordingId: number;
  initialStart?: number;
  initialEnd?: number;
  initialUserId?: string | null;
  speakers?: { user_id: string; username: string }[];
}) {
  const [start, setStart] = useState<string>(String(initialStart));
  const [end, setEnd] = useState<string>(String(initialEnd));
  const [userId, setUserId] = useState<string>(initialUserId != null ? String(initialUserId) : "all");
  const [language, setLanguage] = useState<string>("auto");
  const [prompt, setPrompt] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");

  const retranscribe = useRetranscribeRange(guildId);

  const handleSubmit = async () => {
    setErrorMsg("");
    const startNum = parseFloat(start);
    const endNum = parseFloat(end);
    if (isNaN(startNum) || isNaN(endNum)) {
      setErrorMsg("Please enter valid start and end numbers (in seconds).");
      return;
    }
    if (endNum <= startNum) {
      setErrorMsg("End time must be greater than start time.");
      return;
    }
    if (endNum - startNum > 1800) {
      setErrorMsg("Range cannot exceed 30 minutes (1800 seconds).");
      return;
    }

    try {
      await retranscribe.mutateAsync({
        id: recordingId,
        start_s: startNum,
        end_s: endNum,
        user_id: userId === "all" ? null : parseInt(userId, 10),
        language: language === "auto" ? null : language,
        prompt: prompt.trim() || null,
      });
      onClose();
    } catch (e: any) {
      setErrorMsg(e.message || "Retranscription failed");
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle>Re-transcribe range</DialogTitle>
      <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2, pt: "12px !important" }}>
        {errorMsg && <Alert severity="error">{errorMsg}</Alert>}
        <Box sx={{ display: "flex", gap: 2 }}>
          <TextField
            label="Start (seconds)"
            type="number"
            slotProps={{ htmlInput: { step: "any", min: 0 } }}
            value={start}
            onChange={(e) => setStart(e.target.value)}
            fullWidth
            size="small"
          />
          <TextField
            label="End (seconds)"
            type="number"
            slotProps={{ htmlInput: { step: "any", min: 0 } }}
            value={end}
            onChange={(e) => setEnd(e.target.value)}
            fullWidth
            size="small"
          />
        </Box>
        {speakers.length > 0 && (
          <FormControl size="small" fullWidth>
            <InputLabel id="speaker-select-label">Speaker</InputLabel>
            <Select
              labelId="speaker-select-label"
              value={userId}
              label="Speaker"
              onChange={(e) => setUserId(e.target.value)}
            >
              <MenuItem value="all">All speakers</MenuItem>
              {speakers.map((sp) => (
                <MenuItem key={sp.user_id} value={String(sp.user_id)}>
                  {sp.username || `User ${sp.user_id}`}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        )}
        <FormControl size="small" fullWidth>
          <InputLabel id="lang-select-label">Language</InputLabel>
          <Select
            labelId="lang-select-label"
            value={language}
            label="Language"
            onChange={(e) => setLanguage(e.target.value)}
          >
            <MenuItem value="auto">Auto-detect</MenuItem>
            <MenuItem value="en">English (en)</MenuItem>
            <MenuItem value="ru">Russian (ru)</MenuItem>
            <MenuItem value="uk">Ukrainian (uk)</MenuItem>
            <MenuItem value="de">German (de)</MenuItem>
            <MenuItem value="fr">French (fr)</MenuItem>
            <MenuItem value="es">Spanish (es)</MenuItem>
          </Select>
        </FormControl>
        <TextField
          label="Initial prompt / context (optional)"
          placeholder="e.g. specialized terminology, names"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          fullWidth
          size="small"
        />
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} disabled={retranscribe.isPending}>
          Cancel
        </Button>
        <Button
          variant="contained"
          onClick={handleSubmit}
          disabled={retranscribe.isPending}
          startIcon={retranscribe.isPending ? <CircularProgress size={16} color="inherit" /> : undefined}
        >
          {retranscribe.isPending ? "Re-transcribing…" : "Re-transcribe"}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function Transcript({
  guildId,
  id,
  speakers = [],
}: {
  guildId: string;
  id: number;
  speakers?: { user_id: string; username: string }[];
}) {
  const { data, isPending, error } = useRecordingTranscript(guildId, id);
  const [rangeModal, setRangeModal] = useState<{
    open: boolean;
    start: number;
    end: number;
    userId: string | null;
  }>({ open: false, start: 0, end: 10, userId: null });

  if (isPending) return <Typography variant="body2" sx={{ color: "text.secondary", px: 2 }}>Loading…</Typography>;
  if (error) return <Typography variant="body2" sx={{ color: "error.main", px: 2 }}>{(error as Error).message}</Typography>;
  if (!data || data.length === 0)
    return <Typography variant="body2" sx={{ color: "text.secondary", px: 2 }}>No speech was detected in this recording.</Typography>;
  return (
    <>
      <Box sx={{ display: "flex", justifyContent: "flex-end", px: 2, pt: 1 }}>
        <Button
          size="small"
          startIcon={<Tune fontSize="small" />}
          onClick={() => {
            const last = data[data.length - 1];
            setRangeModal({
              open: true,
              start: 0,
              end: last ? Math.ceil(last.offset_s + last.duration_s) : 30,
              userId: null,
            });
          }}
        >
          Re-transcribe range
        </Button>
      </Box>
      <List disablePadding sx={{ px: 2, pb: 1 }}>
        {data.map((seg, i) => (
          <ListItem
            key={i}
            disableGutters
            dense
            alignItems="flex-start"
            sx={{
              "&:hover .seg-retranscribe-btn": { opacity: 1 },
            }}
          >
            <Typography component="span" variant="caption" sx={{ color: "text.secondary", mt: "3px", width: 72, flexShrink: 0 }}>
              {stamp(seg.offset_s)}
            </Typography>
            <ListItemText
              primary={seg.username || `user ${seg.user_id}`}
              secondary={
                seg.words?.length ? (
                  seg.words.map((w, j) => <WordSpan key={j} word={w} />)
                ) : (
                  seg.text
                )
              }
              slotProps={{
                primary: { variant: "body2", sx: { fontWeight: 600, display: "inline", mr: 1 } },
                secondary: { variant: "body2", sx: { display: "inline", color: "text.primary" } },
              }}
            />
            <IconButton
              size="small"
              className="seg-retranscribe-btn"
              title="Re-transcribe this segment"
              sx={{ opacity: 0, transition: "opacity 0.2s", p: 0.5, ml: 1 }}
              onClick={() =>
                setRangeModal({
                  open: true,
                  start: seg.offset_s,
                  end: Math.round((seg.offset_s + seg.duration_s) * 100) / 100,
                  userId: seg.user_id,
                })
              }
            >
              <Tune fontSize="small" />
            </IconButton>
          </ListItem>
        ))}
      </List>
      {rangeModal.open && (
        <RetranscribeRangeModal
          open={rangeModal.open}
          onClose={() => setRangeModal((prev) => ({ ...prev, open: false }))}
          guildId={guildId}
          recordingId={id}
          initialStart={rangeModal.start}
          initialEnd={rangeModal.end}
          initialUserId={rangeModal.userId}
          speakers={speakers}
        />
      )}
    </>
  );
}

function RecordingCard({ guildId, recording }: { guildId: string; recording: VoiceRecordingInfo }) {
  const [open, setOpen] = useState(false);
  const del = useDeleteRecording(guildId);
  const status = STATUS_CHIP[recording.status];
  const speakers = recording.speakers?.length ?? 0;
  return (
    <Card sx={{ mb: 2 }}>
      <CardContent sx={{ pb: open ? 0 : 2, "&:last-child": { pb: open ? 0 : 2 } }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <Mic sx={{ color: "primary.main", fontSize: 20 }} />
          <Box sx={{ minWidth: 0, flex: 1 }}>
            <Typography variant="body1" noWrap>
              #{recording.id} · {recording.title}
            </Typography>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              {timeAgo(recording.started_at)}
              {speakers > 0 && ` · ${speakers} speaker(s)`}
            </Typography>
          </Box>
          <Chip
            size="small"
            label={status.label}
            sx={{ bgcolor: "action.hover", color: status.color, fontWeight: 600 }}
          />
        </Box>
        {recording.status === "failed" && recording.error && (
          <Typography variant="body2" sx={{ color: "text.secondary", mt: 1 }}>
            {recording.error}
          </Typography>
        )}
        {recording.status === "done" && (
          <Box sx={{ display: "flex", gap: 1, mt: 1.5, flexWrap: "wrap" }}>
            <Button size="small" onClick={() => setOpen(!open)}>
              {open ? "Hide transcript" : "Transcript"}
            </Button>
            <Button size="small" href={`/api/guilds/${guildId}/recordings/${recording.id}/download`}>
              txt
            </Button>
            <Button size="small" href={`/api/guilds/${guildId}/recordings/${recording.id}/download?fmt=srt`}>
              srt
            </Button>
            {recording.speakers?.map((sp) => (
              <Button
                key={sp.user_id}
                size="small"
                href={`/api/guilds/${guildId}/recordings/${recording.id}/audio/${sp.user_id}`}
              >
                audio: {sp.username}
              </Button>
            ))}
            <Button
              size="small"
              color="error"
              onClick={() => {
                if (window.confirm(`Delete recording #${recording.id} with its audio files?`)) {
                  del.mutate(recording.id);
                }
              }}
              disabled={del.isPending}
            >
              Delete
            </Button>
          </Box>
        )}
        {open && recording.status === "done" && (
          <Transcript guildId={guildId} id={recording.id} speakers={recording.speakers} />
        )}
      </CardContent>
    </Card>
  );
}

export function RecordingsPage() {
  const { guildId } = useParams<{ guildId: string }>();
  const gid = guildId ?? "";
  const { me, loading } = useAuth();
  const { data, isPending, error } = useRecordings(gid);

  if (loading) {
    return (
      <AppShell me={me} back title="Recordings">
        <CardSkeleton />
      </AppShell>
    );
  }

  return (
    <AppShell me={me} back title="Recordings">
      {error && (
        <Typography variant="body2" sx={{ color: "error.main", mb: 2 }}>
          {(error as Error).message}
        </Typography>
      )}
      {isPending && <Box sx={{ maxWidth: 760 }}><CardSkeleton /></Box>}
      {data && (
        <Box sx={{ maxWidth: 760 }}>
          {data.length === 0 ? (
            <Card>
              <CardContent>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  No recordings yet. Start one with <code>/record start</code> in a voice channel —
                  every speaker gets their own track, and the transcript appears here.
                </Typography>
              </CardContent>
            </Card>
          ) : (
            data.map((r) => <RecordingCard key={r.id} guildId={gid} recording={r} />)
          )}
        </Box>
      )}
    </AppShell>
  );
}
