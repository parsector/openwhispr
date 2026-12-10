import React from "react";
import { createRoot } from "react-dom/client";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import SystemUpdates from "./components/settings/SystemUpdates";
import { ToastContext } from "./components/ui/useToast";
import english from "./locales/en/translation.json";
import "./assets/fonts/noto-sans.css";
import "./index.css";

const i18n = i18next.createInstance();
await i18n.init({
  lng: "en",
  resources: { en: { translation: english } },
  interpolation: { escapeValue: false },
});

Object.assign(window, {
  electronAPI: {
    getUpdateStatus: async () => ({
      updateMode: "user_choice",
      policyReady: true,
      updateAvailable: true,
      updateDownloaded: false,
      isDevelopment: false,
      isSupported: true,
    }),
    getUpdateInfo: async () => ({
      version: "1.17.1",
      releaseNotes: await (await fetch("/update-notes.fixture.json")).json(),
    }),
    getAppVersion: async () => ({ version: "1.17.0" }),
    onUpdateAvailable: (callback: (event: null, info: unknown) => void) => {
      Object.assign(window, {
        setUpdateNotes: (notes: unknown) =>
          callback(null, { version: "1.17.1", releaseNotes: notes }),
      });
      return () => {};
    },
    onUpdateDownloadProgress: (callback: (event: null, progress: unknown) => void) => {
      Object.assign(window, { setUpdateProgress: () => callback(null, { percent: 42 }) });
      return () => {};
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <ToastContext.Provider value={{ toast: () => "", dismiss() {} }}>
      <main className="mx-auto max-w-xl p-6 text-primary">
        <SystemUpdates active showAlertDialog={() => {}} showConfirmDialog={() => {}} />
      </main>
    </ToastContext.Provider>
  </I18nextProvider>
);
