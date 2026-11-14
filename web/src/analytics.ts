declare global {
  interface Window {
    umami?: {
      track: (eventName: string, eventData?: Record<string, any>) => void;
    };
  }
}

let initialized = false;

export function initAnalytics(url?: string, websiteId?: string): void {
  if (initialized || !url || !websiteId) {
    return;
  }
  if (typeof document === "undefined") {
    return;
  }
  // Check if already injected
  if (document.querySelector(`script[data-website-id="${websiteId}"]`)) {
    initialized = true;
    return;
  }
  const script = document.createElement("script");
  script.defer = true;
  script.src = url;
  script.setAttribute("data-website-id", websiteId);
  document.head.appendChild(script);
  initialized = true;
}

export function trackEvent(name: string, data?: Record<string, any>): void {
  try {
    if (typeof window !== "undefined" && window.umami && typeof window.umami.track === "function") {
      window.umami.track(name, data);
    }
  } catch {
    // Analytics errors should never disrupt user interactions
  }
}
