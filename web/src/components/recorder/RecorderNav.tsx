import { Box, IconButton, ListItemButton, ListItemIcon, ListItemText, Tooltip, Typography } from "@mui/material";
import { MsIcon } from "../MsIcon";
import { IconMic } from "../icons";

/**
 * The recorder-local sidebar (the second one, next to the app nav): section
 * switching for the recorder page with its own persisted collapse state,
 * mirroring the player page. Collapses to an icon rail.
 */
export type RecorderTab = "record" | "recordings";

export const RECORDER_TABS: { id: RecorderTab; label: string; icon: React.ReactNode }[] = [
  { id: "record", label: "Record", icon: <IconMic fontSize={22} /> },
  { id: "recordings", label: "Recordings", icon: <MsIcon name="library_music" fontSize={22} /> },
];

export function RecorderNav({
  tab,
  onTab,
  collapsed,
  onToggle,
}: {
  tab: RecorderTab;
  onTab: (t: RecorderTab) => void;
  collapsed: boolean;
  onToggle: () => void;
}) {
  return (
    <Box
      sx={{
        width: collapsed ? 64 : 200,
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        height: "100%",
        transition: (tt) => tt.transitions.create("width", { duration: tt.transitions.duration.standard }),
      }}
    >
      {/* Header row: the collapse toggle doubles as it on the rail. */}
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: collapsed ? "center" : "space-between", px: collapsed ? 0 : 1.5, pt: 1, minHeight: 48 }}>
        {!collapsed && (
          <Typography variant="overline" sx={{ color: "text.secondary", pl: 1 }}>
            Recorder
          </Typography>
        )}
        <Tooltip title={collapsed ? "Expand recorder menu" : "Collapse recorder menu"}>
          <IconButton onClick={onToggle} aria-label={collapsed ? "Expand recorder menu" : "Collapse recorder menu"} size="small">
            <MsIcon name={collapsed ? "arrow_menu_open" : "arrow_menu_close"} fill={false} fontSize={22} />
          </IconButton>
        </Tooltip>
      </Box>
      <Box component="nav" sx={{ flex: 1, overflowY: "auto", pt: 0.5 }}>
        {RECORDER_TABS.map((t) => (
          <Tooltip key={t.id} title={collapsed ? t.label : undefined} placement="right" disableInteractive>
            <ListItemButton
              selected={tab === t.id}
              onClick={() => onTab(t.id)}
              sx={{
                borderRadius: collapsed ? "50%" : 999,
                mb: 0.5,
                justifyContent: collapsed ? "center" : "flex-start",
                ...(collapsed
                  ? { width: 48, height: 48, minHeight: 48, px: 0, mx: "auto" }
                  : { minHeight: 44, px: 2, mx: 1.25 }),
              }}
            >
              <ListItemIcon sx={{ minWidth: collapsed ? 0 : 40, justifyContent: "center" }}>
                {t.icon}
              </ListItemIcon>
              {!collapsed && (
                <ListItemText primary={t.label} slotProps={{ primary: { noWrap: true, variant: "body1" } }} />
              )}
            </ListItemButton>
          </Tooltip>
        ))}
      </Box>
    </Box>
  );
}
