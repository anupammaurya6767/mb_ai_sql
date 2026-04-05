/* global chrome */

document.addEventListener("DOMContentLoaded", () => {
  chrome.storage.sync.get(["apiBaseUrl", "apiKey"], (st) => {
    if (st.apiBaseUrl) document.getElementById("apiBaseUrl").value = st.apiBaseUrl;
    if (st.apiKey) document.getElementById("apiKey").value = st.apiKey;
  });

  document.getElementById("save").addEventListener("click", () => {
    const apiBaseUrl = document.getElementById("apiBaseUrl").value.trim().replace(/\/+$/, "");
    const apiKey = document.getElementById("apiKey").value.trim();
    chrome.storage.sync.set({ apiBaseUrl, apiKey }, () => {
      const el = document.getElementById("status");
      el.textContent = "Saved.";
      setTimeout(() => {
        el.textContent = "";
      }, 2500);
    });
  });
});
