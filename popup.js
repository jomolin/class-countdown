document.getElementById('btn-trigger').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'cc:trigger' });
});
document.getElementById('btn-reset').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'cc:reset' });
});
document.getElementById('shortcuts-link').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});
