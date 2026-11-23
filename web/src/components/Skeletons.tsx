import { Box, Card, CardContent, Skeleton, Stack } from "@mui/material";

/** One MD3 card-shaped placeholder: title line plus two body lines. */
export function CardSkeleton({ height }: { height?: number | string }) {
  return (
    <Card>
      <CardContent>
        <Skeleton width="38%" height={28} sx={{ mb: 1.5 }} />
        <Skeleton width="82%" />
        <Skeleton width="58%" />
        {height !== undefined && <Skeleton width="100%" height={height} sx={{ mt: 1.5 }} />}
      </CardContent>
    </Card>
  );
}

/** A stack of list-row placeholders: avatar square plus two text lines. */
export function RowsSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <Stack spacing={1.25}>
      {Array.from({ length: rows }, (_, i) => (
        <Box key={i} sx={{ display: "flex", gap: 2, py: 0.75 }}>
          <Skeleton variant="rounded" width={40} height={40} />
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Skeleton width={`${72 - (i % 3) * 9}%`} />
            <Skeleton width={`${42 + (i % 2) * 12}%`} />
          </Box>
        </Box>
      ))}
    </Stack>
  );
}

/** Player page placeholder mimicking the real two-column layout. */
export function PlayerPageSkeleton() {
  return (
    <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", lg: "3fr 2fr" }, gap: 2, alignItems: "start" }}>
      <Stack spacing={2}>
        <CardSkeleton />
        <CardSkeleton />
      </Stack>
      <Stack spacing={2}>
        <CardSkeleton />
        <CardSkeleton height={140} />
      </Stack>
    </Box>
  );
}

/** Recorder "Record" tab placeholder: center physical node cluster + dock skeleton. */
export function RecordTabSkeleton() {
  return (
    <Box sx={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, height: "100%", p: 2 }}>
      <Box sx={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", position: "relative" }}>
        <Box sx={{ position: "relative", width: 280, height: 280, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <Skeleton variant="circular" width={64} height={64} sx={{ position: "absolute", top: 10, left: 110 }} />
          <Skeleton variant="circular" width={64} height={64} sx={{ position: "absolute", top: 80, left: 20 }} />
          <Skeleton variant="circular" width={64} height={64} sx={{ position: "absolute", top: 80, right: 20 }} />
          <Skeleton variant="circular" width={64} height={64} sx={{ position: "absolute", bottom: 20, left: 50 }} />
          <Skeleton variant="circular" width={64} height={64} sx={{ position: "absolute", bottom: 20, right: 50 }} />
        </Box>
      </Box>
      <Box sx={{ display: "flex", justifyContent: "center", pb: 2 }}>
        <Skeleton variant="rounded" height={56} sx={{ width: "85%", maxWidth: 680, borderRadius: "999px" }} />
      </Box>
    </Box>
  );
}

/** Recorder left recordings list placeholder. */
export function RecordingsListSkeleton() {
  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 1, p: 1, height: "100%" }}>
      <Box sx={{ display: "flex", gap: 1, mb: 1 }}>
        <Skeleton variant="rounded" height={36} sx={{ flex: 1, borderRadius: 1 }} />
        <Skeleton variant="rounded" width={36} height={36} sx={{ borderRadius: 1 }} />
      </Box>
      <Skeleton width={60} height={16} sx={{ my: 0.5 }} />
      {Array.from({ length: 6 }, (_, i) => (
        <Box
          key={i}
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 1.5,
            p: 1.25,
            borderRadius: 2,
            bgcolor: (t) => t.palette.mode === "dark" ? "rgba(255,255,255,0.03)" : "rgba(0,0,0,0.02)",
          }}
        >
          <Skeleton variant="circular" width={24} height={24} />
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Skeleton width={`${55 + (i % 3) * 12}%`} height={20} />
            <Skeleton width="35%" height={14} />
          </Box>
          <Skeleton variant="rounded" width={44} height={22} sx={{ borderRadius: "12px" }} />
        </Box>
      ))}
    </Box>
  );
}

/** Recorder right transcript + audio player placeholder. */
export function TranscriptPanelSkeleton() {
  return (
    <Box sx={{ display: "flex", flexDirection: "column", height: "100%", gap: 1.5, p: 1.5 }}>
      {/* Header */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <Skeleton width="35%" height={32} />
        <Box sx={{ flex: 1 }} />
        <Skeleton variant="rounded" width={75} height={24} sx={{ borderRadius: "12px" }} />
        <Skeleton variant="circular" width={32} height={32} />
      </Box>

      {/* Controls */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
        <Skeleton variant="circular" width={40} height={40} />
        <Skeleton width={120} height={20} />
        <Box sx={{ flex: 1 }} />
        <Skeleton variant="rounded" width={110} height={32} sx={{ borderRadius: 1 }} />
      </Box>

      {/* Waveforms */}
      <Box sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
        <Skeleton width={180} height={16} />
        <Skeleton variant="rounded" height={44} sx={{ borderRadius: 1 }} />
        <Skeleton variant="rounded" height={64} sx={{ borderRadius: 1 }} />
      </Box>

      {/* Transcript lines */}
      <Box sx={{ flex: 1, display: "flex", flexDirection: "column", gap: 1.5, mt: 1 }}>
        {Array.from({ length: 5 }, (_, i) => (
          <Box key={i} sx={{ display: "flex", gap: 1.5, alignItems: "flex-start", py: 0.5 }}>
            <Skeleton width={50} height={18} sx={{ flexShrink: 0 }} />
            <Skeleton width={70} height={18} sx={{ flexShrink: 0 }} />
            <Skeleton width={`${80 - (i % 4) * 12}%`} height={18} sx={{ flex: 1 }} />
          </Box>
        ))}
      </Box>
    </Box>
  );
}

/** Full Recordings tab skeleton (two-column list + player). */
export function RecordingsTabSkeleton() {
  return (
    <Box sx={{ display: "flex", alignItems: "stretch", flex: 1, minHeight: 0, height: "100%", gap: 1.5, p: 1 }}>
      <Box sx={{ width: { xs: "100%", lg: 340 }, flexShrink: 0 }}>
        <RecordingsListSkeleton />
      </Box>
      <Box sx={{ flex: 1, display: { xs: "none", lg: "flex" }, minWidth: 0 }}>
        <TranscriptPanelSkeleton />
      </Box>
    </Box>
  );
}

