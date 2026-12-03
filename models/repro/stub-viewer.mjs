// Stands in for app/asset-viewer.mjs in the dialog repro: counts how often a model is handed to the 3D view.
export function renderAsset() {
  window.__viewerCalls = (window.__viewerCalls ?? 0) + 1;
  return () => { window.__viewerDisposed = (window.__viewerDisposed ?? 0) + 1; };
}
