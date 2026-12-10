const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("historyAPI", {
  get: () => ipcRenderer.invoke("history:get"),
  clear: () => ipcRenderer.invoke("history:clear"),
  audio: (name) => ipcRenderer.invoke("history:audio", name),
  retry: (name) => ipcRenderer.invoke("history:retry", name),
  openFolder: () => ipcRenderer.invoke("history:open-folder"),
  // The main process sends the full list again after each change.
  onChanged: (cb) => ipcRenderer.on("history:changed", (_e, list) => cb(list)),
});
