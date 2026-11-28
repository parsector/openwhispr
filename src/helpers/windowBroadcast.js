const { speakerRendererPayload } = require("./speakerRendererPayload");
const { BrowserWindow } = require("electron");

function broadcastToWindows(channel, data) {
  const windows = BrowserWindow.getAllWindows();
  windows.forEach((win) => {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, ["note-added", "note-updated"].includes(channel)
        ? speakerRendererPayload(data) : data);
    }
  });
}

module.exports = { broadcastToWindows };
