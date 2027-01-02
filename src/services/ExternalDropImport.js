/**
 * ExternalDropImport.js
 * Lets files and folders be dragged in from Explorer / Finder anywhere on the main window.
 * Dropped media is copied into files/clips, files/soundbites or files/pictures (by extension)
 * by the main process, then the library is rescanned and every view is told to refresh.
 *
 * Internal drags (playlist reordering, layout cell swaps) never carry the 'Files' type,
 * so they are left alone.
 */

const TYPE_LABELS = {
    clip: ['video', 'videos'],
    soundbite: ['audio file', 'audio files'],
    picture: ['image', 'images']
};

function isExternalFileDrag(e) {
    const types = e && e.dataTransfer && e.dataTransfer.types;
    if (!types) return false;
    return Array.prototype.indexOf.call(types, 'Files') !== -1;
}

function describeImport(result) {
    const counts = {};
    for (const item of (result.imported || [])) {
        counts[item.type] = (counts[item.type] || 0) + 1;
    }
    const parts = Object.keys(TYPE_LABELS)
        .filter((t) => counts[t])
        .map((t) => `${counts[t]} ${counts[t] === 1 ? TYPE_LABELS[t][0] : TYPE_LABELS[t][1]}`);
    const skipped = (result.skipped || []).length;
    let text = parts.length ? `Added ${parts.join(', ')}` : 'Nothing was added';
    if (skipped) {
        const reasons = [...new Set(result.skipped.map((s) => s.reason))].slice(0, 2).join('; ');
        text += ` · skipped ${skipped} (${reasons})`;
    }
    return text;
}

export function installExternalDropImport({ enabled = true } = {}) {
    if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
    const api = window.electronAPI;
    const canImport = Boolean(enabled && api && typeof api.importFiles === 'function' && typeof api.getPathForFile === 'function');

    let dragDepth = 0;
    let busy = false;
    let toastTimer = null;

    const overlay = document.createElement('div');
    overlay.className = 'external-drop-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.cssText = [
        'position:fixed', 'inset:0', 'z-index:2147483000', 'display:none',
        'align-items:center', 'justify-content:center', 'pointer-events:none',
        'background:rgba(8,8,16,0.72)', 'backdrop-filter:blur(2px)'
    ].join(';');
    const overlayBox = document.createElement('div');
    overlayBox.style.cssText = [
        'padding:28px 40px', 'border-radius:16px', 'font:600 20px system-ui,sans-serif', 'text-align:center',
        'color:var(--text-primary,#fff)', 'border:3px dashed var(--accent-primary,#4a6cf7)',
        'background:var(--bg-secondary,rgba(30,30,50,0.9))', 'max-width:70vw', 'line-height:1.4'
    ].join(';');
    overlay.appendChild(overlayBox);

    const toast = document.createElement('div');
    toast.className = 'external-drop-toast';
    toast.setAttribute('role', 'status');
    toast.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:28px', 'transform:translateX(-50%)', 'z-index:2147483001',
        'display:none', 'padding:12px 20px', 'border-radius:10px', 'font:500 14px system-ui,sans-serif',
        'color:var(--text-primary,#fff)', 'background:var(--bg-secondary,#1e1e32)',
        'border:1px solid var(--accent-primary,#4a6cf7)', 'box-shadow:0 8px 24px rgba(0,0,0,0.5)', 'max-width:80vw'
    ].join(';');

    document.body.appendChild(overlay);
    document.body.appendChild(toast);

    const showOverlay = (html) => {
        overlayBox.innerHTML = html;
        overlay.style.display = 'flex';
    };
    const hideOverlay = () => {
        overlay.style.display = 'none';
    };
    const showToast = (text, ms = 5000) => {
        toast.textContent = text;
        toast.style.display = 'block';
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toast.style.display = 'none'; }, ms);
    };

    const dropPrompt = '<div>Drop to add to your library</div>' +
        '<div style="font-weight:400;font-size:14px;opacity:0.8;margin-top:8px">Videos → clips · Audio → soundbites · Images → pictures<br>Files are copied; folders keep their name</div>';

    const unsubscribeProgress = (canImport && typeof api.onImportProgress === 'function')
        ? api.onImportProgress((info) => {
            if (!busy || !info) return;
            const name = String(info.name || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            showOverlay(`<div>Copying ${info.index + 1} of ${info.total}…</div><div style="font-weight:400;font-size:14px;opacity:0.8;margin-top:8px">${name}</div>`);
        })
        : null;

    const onDragEnter = (e) => {
        if (!isExternalFileDrag(e)) return;
        e.preventDefault();
        dragDepth++;
        if (canImport && !busy) showOverlay(dropPrompt);
    };
    const onDragOver = (e) => {
        if (!isExternalFileDrag(e)) return;
        // Must cancel dragover or the window would navigate to the dropped file
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = (canImport && !busy) ? 'copy' : 'none';
    };
    const onDragLeave = (e) => {
        if (!isExternalFileDrag(e)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0 && !busy) hideOverlay();
    };
    const onDrop = async (e) => {
        if (!isExternalFileDrag(e)) return;
        e.preventDefault();
        dragDepth = 0;
        if (!canImport || busy) {
            if (!busy) hideOverlay();
            return;
        }
        const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
        const paths = files.map((f) => api.getPathForFile(f)).filter(Boolean);
        if (paths.length === 0) {
            hideOverlay();
            showToast('Could not read the dropped items.');
            return;
        }
        busy = true;
        showOverlay('<div>Copying…</div>');
        try {
            const result = await api.importFiles(paths);
            if (!result || !result.success) {
                showToast(`Import failed: ${(result && result.error) || 'unknown error'}`, 8000);
                return;
            }
            const types = [...new Set((result.imported || []).map((i) => i.type))];
            if (window.dataService && typeof window.dataService.getMedia === 'function') {
                for (const t of types) {
                    try { await window.dataService.getMedia(t); } catch (_) {}
                }
            }
            for (const t of types) {
                window.dispatchEvent(new CustomEvent('hypnostation-media-updated', {
                    detail: { type: t, files: result.imported.filter((i) => i.type === t).map((i) => i.relPath) }
                }));
            }
            showToast(describeImport(result), result.skipped && result.skipped.length ? 8000 : 5000);
        } catch (err) {
            showToast(`Import failed: ${(err && err.message) || err}`, 8000);
        } finally {
            busy = false;
            hideOverlay();
        }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);

    return () => {
        window.removeEventListener('dragenter', onDragEnter);
        window.removeEventListener('dragover', onDragOver);
        window.removeEventListener('dragleave', onDragLeave);
        window.removeEventListener('drop', onDrop);
        if (unsubscribeProgress) unsubscribeProgress();
        if (toastTimer) clearTimeout(toastTimer);
        overlay.remove();
        toast.remove();
    };
}
