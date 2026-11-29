import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import {
  Badge,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  Pagination,
  ListItemButton,
  ListItemText,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { IconSearch } from "../components/icons";
import { MsIcon } from "../components/MsIcon";
import { RecorderNav, type RecorderTab } from "../components/recorder/RecorderNav";
import { RecorderDockSlot, type RecorderFields } from "../components/recorder/RecorderDock";
import { ParticipantGraph } from "../components/recorder/ParticipantGraph";
import { LiveDraftPanel } from "../components/recorder/LiveDraftPanel";
import {
  RecordTabSkeleton,
  RecordingsListSkeleton,
  RecordingsTabSkeleton,
  TranscriptPanelSkeleton,
} from "../components/Skeletons";
import {
  useRecordingActive,
  useRecordingDetails,
  useRecordingPeaks,
  useRecordingStart,
  useRecordingStop,
  useRecordingTranscript,
  useRecordings,
  type RecordingFilters,
} from "../queries";
import { TranscriptPanel } from "../components/recorder/TranscriptPanel";
import { useMediaQuery } from "@mui/material";
import type { Theme } from "@mui/material/styles";
import { FilterList, RadioButtonChecked } from "@mui/icons-material";
import { useAuth } from "../useAuth";
import { useFeedback } from "../components/Feedback";
import { AppShell } from "../components/AppShell";
import { useRecorderEvents, useSocketOpen, sendRecorderCommand } from "../usePlayerSocket";
import { api } from "../api";
import type { DraftSegment, RecordingActive, VoiceRecordingInfo } from "../api";

/** Recording-relative HH:MM:SS for list cards. */
function durationLabel(durationS: number): string {
  const s = Math.floor(durationS);
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function timeLabel(iso: string): string {
  const d = new Date(iso.endsWith("Z") ? iso : `${iso}Z`);
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

// ---------------------------------------------------------------------------
// Record tab (live)
// ---------------------------------------------------------------------------

function RecordTab({
  active,
  speaking,
  audioLevel,
  audioBands,
}: {
  guildId: string;
  active: RecordingActive | null;
  speaking: Set<string>;
  audioLevel: number;
  audioBands: [number, number, number, number];
}) {
  return (
    <Box sx={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, height: "100%" }}>
      {active ? (
        <ParticipantGraph
          active={active}
          speaking={speaking}
          audioLevel={audioLevel}
          audioBands={audioBands}
        />
      ) : (
        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", flex: 1, p: 3 }}>
          <Card sx={{ maxWidth: 480, width: "100%" }}>
            <CardContent sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1.5, textAlign: "center" }}>
              <RadioButtonChecked sx={{ fontSize: 44 }} />
              <Typography variant="h6">No active recording</Typography>
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                Press the REC button in the dock below (or use <code>/record start</code>) while
                sitting in a voice channel. The graph, live timer and draft transcription appear
                here.
              </Typography>
            </CardContent>
          </Card>
        </Box>
      )}
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Recordings tab (library)
// ---------------------------------------------------------------------------

function RecordingsTab({
  guildId,
  filters,
  onFiltersChange,
}: {
  guildId: string;
  filters: RecordingFilters;
  onFiltersChange: (f: RecordingFilters) => void;
}) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const listQuery = useMemo(
    () => ({ ...filters, limit: pageSize, offset: (page - 1) * pageSize }),
    [filters, page, pageSize],
  );
  const { data, isPending } = useRecordings(guildId, listQuery);
  const [selected, setSelected] = useState<number | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const recordings = data?.recordings ?? [];
  const total = data?.total ?? 0;
  // Narrow screens show either the list or the player view, never both.
  const isNarrow = useMediaQuery((t: Theme) => t.breakpoints.down("lg"));
  const showList = !isNarrow || selected === null;
  const showPlayer = !isNarrow || selected !== null;

  const applyFilters = useCallback(
    (f: RecordingFilters) => {
      onFiltersChange(f);
      setPage(1);
    },
    [onFiltersChange],
  );

  // Group by day for the markers.
  const groups = useMemo(() => {
    const map = new Map<string, VoiceRecordingInfo[]>();
    for (const r of recordings) {
      const key = dayLabelKey(r.started_at);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(r);
    }
    return [...map.entries()];
  }, [recordings]);

  return (
    <Box sx={{ display: "flex", alignItems: "stretch", flex: 1, minHeight: 0, height: "100%", overflow: "hidden", gap: 1.5, p: 1 }}>
      {showPlayer && (
      <Box sx={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        {isNarrow && (
          <Tooltip title="Back to the list">
            <IconButton
              onClick={() => setSelected(null)}
              aria-label="Back to the list"
              sx={{ alignSelf: "flex-start", mb: 0.5 }}
            >
              <MsIcon name="arrow_back" fontSize={22} />
            </IconButton>
          </Tooltip>
        )}
        <RecorderRightPanel
          guildId={guildId}
          selectedId={selected}
          recordings={recordings}
          onDeleted={() => setSelected(null)}
        />
      </Box>
      )}
      {showList && (
      <Box sx={{ width: { xs: "100%", lg: 380 }, flexShrink: 0, display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
        <Box sx={{ display: "flex", gap: 1 }}>
          <TextField
            size="small"
            fullWidth
            placeholder="Search recordings…"
            value={filters.search ?? ""}
            onChange={(e) => {
              applyFilters({ ...filters, search: e.target.value || undefined });
            }}
            slotProps={{
              input: {
                startAdornment: (
                  <InputAdornment position="start">
                    <IconSearch fontSize={20} />
                  </InputAdornment>
                ),
              },
            }}
          />
          <Tooltip title="Filters">
            <IconButton onClick={() => setFiltersOpen(true)} aria-label="Filters">
              <Badge badgeContent={activeFilterCount(filters)} color="primary">
                <FilterList sx={{ fontSize: 22 }} />
              </Badge>
            </IconButton>
          </Tooltip>
        </Box>
        <Box sx={{ flex: 1, overflowY: "auto", minHeight: 0 }}>
          {isPending && <RecordingsListSkeleton />}
          {data &&
            groups.map(([day, items]) => (
              <Box key={day}>
                <Typography variant="overline" sx={{ color: "text.secondary", px: 1 }}>
                  {day}
                </Typography>
                {items.map((r) => (
                  <ListItemButton
                    key={r.id}
                    selected={selected === r.id}
                    onClick={() => setSelected(r.id)}
                    sx={{ borderRadius: 2, mb: 0.5, alignItems: "center" }}
                  >
                    <MsIcon name="graphic_eq" fontSize={20} sx={{ mr: 1.5, color: "primary.main" }} />
                    <ListItemText
                      primary={`#${r.id} · ${r.title}`}
                      secondary={`${durationLabel(r.duration_s)} · ${timeLabel(r.started_at)}`}
                      slotProps={{
                        primary: { noWrap: true, variant: "body2" },
                        secondary: { variant: "caption", sx: { fontVariantNumeric: "tabular-nums" } },
                      }}
                    />
                    <StatusChip status={r.status} />
                  </ListItemButton>
                ))}
              </Box>
            ))}
        </Box>
        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}>
          <TextField
            select
            size="small"
            label="Per page"
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            sx={{ width: 130 }}
            slotProps={{ select: { native: true } as never, inputLabel: { shrink: true } }}
          >
            {[10, 25, 50, 100].map((n) => (
              <option key={n} value={n}>
                {n} per page
              </option>
            ))}
          </TextField>
          <Pagination
            count={Math.max(1, Math.ceil(total / pageSize))}
            page={page}
            onChange={(_, p) => setPage(p)}
            size="small"
            color="primary"
          />
        </Box>
      </Box>
      )}
      <RecordingsFiltersModal
        open={filtersOpen}
        filters={filters}
        onFiltersChange={onFiltersChange}
        onClose={() => setFiltersOpen(false)}
      />
    </Box>
  );
}

function StatusChip({ status }: { status: VoiceRecordingInfo["status"] }) {
  const color =
    status === "done" ? "success" : status === "failed" ? "error" : status === "recording" ? "error" : "warning";
  return <Chip size="small" color={color as "success" | "error" | "warning" | "default"} label={status} />;
}

function activeFilterCount(f: RecordingFilters): number {
  return Object.entries(f).filter(([, v]) => v !== undefined && v !== "" && v !== null).length;
}

function dayLabelKey(iso: string): string {
  const d = new Date(iso.endsWith("Z") ? iso : `${iso}Z`);
  const today = new Date();
  const yest = new Date(today.getTime() - 86_400_000);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (same(d, today)) return "Today";
  if (same(d, yest)) return "Yesterday";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function RecordingsFiltersModal({
  open,
  filters,
  onFiltersChange,
  onClose,
}: {
  open: boolean;
  filters: RecordingFilters;
  onFiltersChange: (f: RecordingFilters) => void;
  onClose: () => void;
}) {
  const [local, setLocal] = useState<RecordingFilters>(filters);
  useEffect(() => {
    if (open) setLocal(filters);
  }, [open, filters]);
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Filters</DialogTitle>
      <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2.5, pt: "12px !important" }}>
        <Typography variant="overline" sx={{ color: "text.secondary", mb: -1.5 }}>
          Date range
        </Typography>
        <Box sx={{ display: "flex", gap: 2 }}>
          <TextField
            size="small"
            type="date"
            label="From"
            fullWidth
            value={local.started_after?.slice(0, 10) ?? ""}
            onChange={(e) =>
              setLocal({ ...local, started_after: e.target.value ? `${e.target.value}T00:00:00` : undefined })
            }
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <TextField
            size="small"
            type="date"
            label="To"
            fullWidth
            value={local.started_before?.slice(0, 10) ?? ""}
            onChange={(e) =>
              setLocal({ ...local, started_before: e.target.value ? `${e.target.value}T23:59:59` : undefined })
            }
            slotProps={{ inputLabel: { shrink: true } }}
          />
        </Box>

        <Typography variant="overline" sx={{ color: "text.secondary", mb: -1.5 }}>
          Duration (seconds)
        </Typography>
        <Box sx={{ display: "flex", gap: 2 }}>
          <TextField
            size="small"
            type="number"
            label="Min seconds"
            fullWidth
            value={local.min_duration_s ?? ""}
            onChange={(e) => setLocal({ ...local, min_duration_s: e.target.value ? Number(e.target.value) : undefined })}
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <TextField
            size="small"
            type="number"
            label="Max seconds"
            fullWidth
            value={local.max_duration_s ?? ""}
            onChange={(e) => setLocal({ ...local, max_duration_s: e.target.value ? Number(e.target.value) : undefined })}
            slotProps={{ inputLabel: { shrink: true } }}
          />
        </Box>

        <TextField
          size="small"
          select
          label="Status"
          value={local.status ?? ""}
          onChange={(e) => setLocal({ ...local, status: e.target.value || undefined })}
          slotProps={{ select: { native: true } as never, inputLabel: { shrink: true } }}
        >
          <option value="">All statuses</option>
          <option value="done">Ready (transcribed)</option>
          <option value="failed">Failed</option>
          <option value="queued">Queued for transcription</option>
          <option value="transcribing">Transcribing</option>
          <option value="recording">In progress</option>
        </TextField>

        <TextField
          size="small"
          label="Participant (Username or User ID)"
          placeholder="Filter by speaker"
          value={local.participant ?? ""}
          onChange={(e) => setLocal({ ...local, participant: e.target.value ? e.target.value : undefined })}
          slotProps={{ inputLabel: { shrink: true } }}
        />
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() => {
            onFiltersChange({});
            onClose();
          }}
        >
          Reset
        </Button>
        <Button
          variant="contained"
          onClick={() => {
            onFiltersChange(local);
            onClose();
          }}
        >
          Apply
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function RecorderRightPanel({
  guildId,
  selectedId,
  recordings,
  onDeleted,
}: {
  guildId: string;
  selectedId: number | null;
  recordings: VoiceRecordingInfo[];
  onDeleted?: () => void;
}) {
  const recordingFromList = recordings.find((r) => r.id === selectedId) ?? null;
  const { data: details, isError: detailsError } = useRecordingDetails(guildId, selectedId);
  const recording = details ?? recordingFromList;
  const { data: segments, isPending, isError: transcriptError } = useRecordingTranscript(guildId, selectedId);
  const { data: peaksData } = useRecordingPeaks(guildId, selectedId, "mixed");

  if (selectedId === null) {
    return (
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", p: 3 }}>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          Select a recording on the right to open its transcript and audio.
        </Typography>
      </Box>
    );
  }
  if ((detailsError || transcriptError) && !recording) {
    return (
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", p: 3 }}>
        <Typography variant="body2" color="error">
          Failed to load recording details.
        </Typography>
      </Box>
    );
  }
  if ((isPending && !recording) || !recording) {
    return <TranscriptPanelSkeleton />;
  }
  return (
    <TranscriptPanel
      segments={segments ?? []}
      peaks={peaksData?.peaks ?? []}
      recording={recording}
      guildId={guildId}
      onDeleted={onDeleted}
    />
  );
}

// ---------------------------------------------------------------------------
// Page shell
// ---------------------------------------------------------------------------

export function RecorderPage() {
  const { guildId } = useParams<{ guildId: string }>();
  const gid = guildId ?? "";
  const navigate = useNavigate();
  const routeLocation = useLocation();
  const qc = useQueryClient();
  const { me, loading } = useAuth();
  const [filters, setFilters] = useState<RecordingFilters>({});

  // Live recording state (Record tab): the ws events feed the graph, the
  // draft sidebar and the dock timer.
  const { data: active } = useRecordingActive(gid);
  const [speaking, setSpeaking] = useState<Set<string>>(new Set());
  const [audioLevel, setAudioLevel] = useState(0);
  const [audioBands, setAudioBands] = useState<[number, number, number, number]>([0, 0, 0, 0]);
  const [drafts, setDrafts] = useState<DraftSegment[]>([]);
  const draftSeqRef = useRef(0);
  const [liveTranscript, setLiveTranscript] = useState(false);
  const socketOpen = useSocketOpen(gid);

  const onRecorderEvent = useCallback(
    (e: import("../usePlayerSocket").RecorderEvent) => {
      if (e.type === "recording_speaking") {
        setSpeaking((prev) => {
          const next = new Set(prev);
          if (e.speaking) next.add(String(e.user_id));
          else next.delete(String(e.user_id));
          return next;
        });
      } else if (e.type === "recording_level") {
        setAudioLevel(e.level);
        if (Array.isArray(e.bands) && e.bands.length === 4) {
          setAudioBands([e.bands[0], e.bands[1], e.bands[2], e.bands[3]]);
        } else {
          setAudioBands([e.level, e.level, e.level, e.level]);
        }
      } else if (e.type === "recording_draft") {
        setDrafts((prev) => {
          const seen = new Set(prev.map((d) => d.seq));
          const fresh = e.segments.filter((d) => !seen.has(d.seq));
          return fresh.length ? [...prev, ...fresh] : prev;
        });
        if (e.segments.length) draftSeqRef.current = e.segments[e.segments.length - 1].seq;
      } else if (e.type === "recording_state") {
        qc.setQueryData(["recording-active", gid], e.state);
        qc.invalidateQueries({ queryKey: ["recordings", gid] });
        if (e.state === null) {
          setSpeaking(new Set());
          setAudioLevel(0);
          setAudioBands([0, 0, 0, 0]);
        } else if (Array.isArray(e.state.speaking)) {
          setSpeaking(new Set(e.state.speaking.map(String)));
        }
      }
    },
    [gid, qc],
  );
  useRecorderEvents(gid, onRecorderEvent);

  // Catch-up when the toggle turns on (or the recording id changes). The
  // recording id is a primitive dep on purpose: the active snapshot object
  // is refreshed by polling and would re-trigger this every 3 seconds.
  const activeId = active?.recording_id ?? null;
  useEffect(() => {
    if (!liveTranscript || activeId === null) return;
    let cancelled = false;
    (async () => {
      try {
        const data = await import("../api").then((m) =>
          m.api.recordingDraft(gid, activeId, draftSeqRef.current),
        );
        if (!cancelled && data.segments.length) {
          setDrafts((prev) => {
            const seen = new Set(prev.map((d) => d.seq));
            const fresh = data.segments.filter((d) => !seen.has(d.seq));
            return fresh.length ? [...prev, ...fresh] : prev;
          });
          draftSeqRef.current = data.last_seq;
        }
      } catch {
        // Drafts are best-effort; the final transcript is authoritative.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [liveTranscript, activeId, gid]);

  // Per-viewer opt-in for the server-side draft pipeline (re-send when socket opens).
  useEffect(() => {
    if (!socketOpen) return;
    sendRecorderCommand(gid, { type: "recording_draft_subscribe", on: liveTranscript });
    return () => {
      sendRecorderCommand(gid, { type: "recording_draft_subscribe", on: false });
    };
  }, [gid, liveTranscript, socketOpen]);

  // Reset local drafts when the recording changes.
  useEffect(() => {
    setDrafts([]);
    draftSeqRef.current = 0;
  }, [active?.recording_id]);

  const feedback = useFeedback();
  const startMutation = useRecordingStart(gid, {
    onError: (e: Error) => feedback.show(e.message, "error"),
  });
  const stopMutation = useRecordingStop(gid, {
    onError: (e: Error) => feedback.show(e.message, "error"),
  });
  const [fields, setFields] = useState<RecorderFields>({ title: "", prompt: "", language: "" });
  const { data: myChannel } = useQuery({
    queryKey: ["recorder-my-channel", gid],
    queryFn: () => api.recorderMyChannel(gid),
    enabled: gid !== "" && !active,
  });
  const { data: rawVoiceChannels } = useQuery({
    queryKey: ["recorder-channels", gid],
    queryFn: () => api.voiceChannels(gid),
    enabled: gid !== "" && !active && !myChannel,
  });
  const voiceChannels = useMemo(
    () => (rawVoiceChannels ?? []).filter((c) => !c.name.toLowerCase().includes("__hidden")),
    [rawVoiceChannels],
  );
  // Tab from the URL, like the player page (browser back works).
  const tab: RecorderTab = routeLocation.pathname.endsWith("/list") ? "recordings" : "record";
  const onTab = useCallback(
    (t: RecorderTab) => {
      navigate(t === "recordings" ? `/guild/${gid}/recordings/list` : `/guild/${gid}/recordings`);
    },
    [gid, navigate],
  );
  const [navCollapsed, setNavCollapsed] = useState(
    () => localStorage.getItem("ui.recorderNavCollapsed") === "1",
  );
  const toggleNav = useCallback(() => {
    setNavCollapsed((prev) => {
      localStorage.setItem("ui.recorderNavCollapsed", prev ? "0" : "1");
      return !prev;
    });
  }, []);

  const recorderNav = (
    <RecorderNav tab={tab} onTab={onTab} collapsed={navCollapsed} onToggle={toggleNav} />
  );

  // The recorder dock rides in the AppShell dock slot: pinned below the
  // content column, full width, with the collapsible settings bar above it.
  const dock =
    tab === "record" ? (
      <RecorderDockSlot
        active={active ?? null}
        liveTranscript={liveTranscript}
        onLiveTranscriptToggle={setLiveTranscript}
        onStart={(payload) => startMutation.mutate(payload)}
        onStop={() => stopMutation.mutate()}
        channels={voiceChannels ?? []}
        myChannel={myChannel ?? null}
        fields={fields}
        onFieldsChange={setFields}
      />
    ) : undefined;

  if (loading) {
    return (
      <AppShell me={me} back title="Recorder" leftNav={recorderNav} scroll={false} rightTitle="Recorder">
        {tab === "record" ? <RecordTabSkeleton /> : <RecordingsTabSkeleton />}
      </AppShell>
    );
  }

  const right =
    tab === "record" ? (
      <LiveDraftPanel
        segments={drafts}
        enabled={liveTranscript && active !== null}
        onEnable={setLiveTranscript}
        active={active !== null}
      />
    ) : undefined;

  return (
    <AppShell
      me={me}
      back
      title="Recorder"
      leftNav={recorderNav}
      right={right}
      rightTitle="Recorder"
      rightBadge={drafts.length}
      dock={dock}
      scroll={false}
    >
      {tab === "record" ? (
        <RecordTab
          guildId={gid}
          active={active ?? null}
          speaking={speaking}
          audioLevel={audioLevel}
          audioBands={audioBands}
        />
      ) : (
        <RecordingsTab guildId={gid} filters={filters} onFiltersChange={setFilters} />
      )}
    </AppShell>
  );
}
