const {
    contextBridge,
    ipcRenderer
} = require('electron');

contextBridge.exposeInMainWorld('splashAPI', {
    getMedal: () => ipcRenderer.invoke('get-splash-medal'),
    onMedalUpdated: (callback) => {
        ipcRenderer.on('splash-medal-updated', (event, medal) => callback(medal));
    }
});
