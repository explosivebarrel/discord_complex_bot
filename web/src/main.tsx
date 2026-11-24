import React, { useEffect, useMemo } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { CssBaseline, GlobalStyles, ThemeProvider } from "@mui/material";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppThemeContext, getAuroraTuning, getGlassBackdrop, getGlassTuning } from "./themes/AppThemeContext";
import { buildTheme } from "./themes/buildTheme";
import { getScheme } from "./themes/palettes";
import { useLocalPrefValue } from "./useLocalPrefValue";
import { AuroraBackground } from "./components/AuroraBackground";
import { AuroraMeshBackground } from "./components/AuroraMeshBackground";
import { GlassBackground } from "./components/GlassBackground";
import { GlassScene, webglSupported } from "./components/glass/GlassScene";
import "@fontsource/roboto/400.css";
import "@fontsource/roboto/500.css";
import "@fontsource/roboto/700.css";
import { LoginPage } from "./pages/LoginPage";
import { GuildsPage } from "./pages/GuildsPage";
import { PlayerPage } from "./pages/PlayerPage";
import { AboutPage } from "./pages/AboutPage";
import { AdminPage } from "./pages/AdminPage";
import { SettingsPage } from "./pages/SettingsPage";
import { ExtensionPage } from "./pages/ExtensionPage";
import { StatsPage } from "./pages/StatsPage";
import { PostsPage } from "./pages/PostsPage";
import { ModerationPage } from "./pages/ModerationPage";
import { RecorderPage } from "./pages/RecorderPage";
import { SandboxPage } from "./pages/SandboxPage";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // A failed request shows the page error; 401 already redirects in api.ts.
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

/** Theme provider + persisted theme choice + animated backdrops. */
function ThemedApp({ children }: { children: React.ReactNode }) {
  const [themeId, setThemeId] = useLocalPrefValue("ui.theme", "dark");
  const [glassBg, setGlassBg] = useLocalPrefValue("ui.glassBg", "stars-dense");
  const [glassTuningRaw, setGlassTuningRaw] = useLocalPrefValue("ui.glassTuning", "");
  const [cbRaw, setCbRaw] = useLocalPrefValue("ui.cbPalette", "");
  const [auroraTuningRaw, setAuroraTuningRaw] = useLocalPrefValue("ui.auroraTuning", "");
  const glassTuning = getGlassTuning(glassTuningRaw);
  const auroraTuning = getAuroraTuning(auroraTuningRaw);
  const scheme = getScheme(themeId);
  const theme = useMemo(() => buildTheme(scheme), [scheme]);
  // Full WebGL glass: the procedural backdrop + shader lenses live in one
  // scene; without WebGL the CSS frosted glass over the 2D canvas remains.
  const glassWebgl = !!scheme.surface.islands && webglSupported();
  // Native widgets (scrollbars, form controls) follow the color scheme.
  useEffect(() => {
    document.documentElement.style.colorScheme = scheme.mode;
  }, [scheme]);
  return (
    <AppThemeContext.Provider
      value={{
        scheme,
        setThemeId,
        glassBackdrop: getGlassBackdrop(glassBg),
        setGlassBackdrop: setGlassBg,
        glassTuning,
        setGlassTuning: (t) => setGlassTuningRaw(JSON.stringify(t)),
        auroraTuning,
        setAuroraTuning: (t) => setAuroraTuningRaw(JSON.stringify(t)),
        glassWebgl,
        cbPalette: cbRaw === "1",
        setCbPalette: (v) => setCbRaw(v ? "1" : "0"),
      }}
    >
      <ThemeProvider theme={theme}>
        {scheme.aurora &&
          (auroraTuning.mesh && webglSupported() ? <AuroraMeshBackground /> : <AuroraBackground />)}
        {scheme.surface.islands && (glassWebgl ? <GlassScene /> : <GlassBackground />)}
        <CssBaseline />
        {/* Local subset of Material Symbols Rounded (Google Material icons,
            https://fonts.google.com/icons): only the glyph names used by
            MsIcon, served from /fonts. */}
        <GlobalStyles
          styles={{
            "@font-face": {
              fontFamily: '"Material Symbols Rounded"',
              fontStyle: "normal",
              fontWeight: "100 700",
              fontDisplay: "block",
              // The font is served immutable for a year: bump ?v= on every
              // subset rebuild, or clients keep the old file for a year.
              src: 'url("/fonts/material-symbols-rounded-subset.woff2?v=13") format("woff2")',
            },
          }}
        />
        {children}
      </ThemeProvider>
    </AppThemeContext.Provider>
  );
}

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error.message || "Unexpected rendering error" };
  }
  render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: 32, textAlign: "center", fontFamily: "sans-serif" }}>
          <h2>Something went wrong</h2>
          <p style={{ opacity: 0.7 }}>{this.state.message}</p>
          <button onClick={() => window.location.reload()} style={{ padding: "8px 16px", cursor: "pointer" }}>
            Reload page
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
      <ThemedApp>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<GuildsPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/about" element={<AboutPage />} />
            {/* The player's nested views get their own URLs, so the browser
                back button and the page's Back controls behave normally. */}
            <Route path="/guild/:guildId" element={<PlayerPage />} />
            <Route path="/guild/:guildId/collection" element={<PlayerPage />} />
            <Route path="/guild/:guildId/collection/liked" element={<PlayerPage />} />
            <Route path="/guild/:guildId/collection/playlist/:plId" element={<PlayerPage />} />
            <Route path="/guild/:guildId/collection/external" element={<PlayerPage />} />
            <Route path="/guild/:guildId/history" element={<PlayerPage />} />
            <Route path="/guild/:guildId/admin" element={<AdminPage />} />
            <Route path="/guild/:guildId/stats" element={<StatsPage />} />
            <Route path="/guild/:guildId/posts" element={<PostsPage />} />
            <Route path="/guild/:guildId/moderation" element={<ModerationPage />} />
            <Route path="/guild/:guildId/recordings" element={<RecorderPage />} />
            <Route path="/guild/:guildId/recordings/list" element={<RecorderPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/extension" element={<ExtensionPage />} />
            <Route path="/sandbox" element={<SandboxPage />} />
          </Routes>
        </BrowserRouter>
      </ThemedApp>
    </QueryClientProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
