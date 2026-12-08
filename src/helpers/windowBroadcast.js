const { speakerRendererPayload } = require("./speakerRendererPayload");
const { BrowserWindow } = require("electron");

function broadcastToWindows(channel, data) {
  const windows = BrowserWindow.getAllWindows();
  for (const win of windows) {
    if (!win || win.isDestroyed() || win.webContents?.isDestroyed?.()) continue;
    try {
      win.webContents.send(
        channel,
        ["note-added", "note-updated"].includes(channel) ? speakerRendererPayload(data) : data
      );
    } catch {
      // Skip windows mid-teardown so remaining windows still receive the broadcast.
    }
  }
}

module.exports = { broadcastToWindows };
