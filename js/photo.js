// Photo handling: decode (respecting EXIF orientation), downscale, and burn a
// visible tag (user, time, location) into the image. Re-encoding through a canvas
// also strips EXIF metadata such as the phone model.

export async function loadPhoto(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not read that photo.'));
      img.src = URL.createObjectURL(file);
    });
  }
}

export function formatTime(date) {
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function renderStamped(canvas, img, tag, maxSide = 1600) {
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);

  const lines = [
    `${tag.username} · ${formatTime(tag.time)}`,
    tag.lat == null ? 'Location not set'
      : `${tag.lat.toFixed(6)}, ${tag.lng.toFixed(6)}` +
        (tag.adjusted ? ' (pin adjusted)' : tag.accuracy ? ` ±${Math.round(tag.accuracy)} m` : ''),
  ];
  const fs = Math.max(14, Math.round(Math.min(w, h) / 28));
  const pad = Math.round(fs * 0.6), lh = Math.round(fs * 1.3);
  const barH = pad * 2 + lh * lines.length;
  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.fillRect(0, h - barH, w, barH);
  ctx.fillStyle = '#fff';
  ctx.font = `600 ${fs}px system-ui, -apple-system, Segoe UI, Roboto, sans-serif`;
  ctx.textBaseline = 'top';
  lines.forEach((t, i) => ctx.fillText(t, pad, h - barH + pad + i * lh + (lh - fs) / 2, w - pad * 2));
}

export function canvasToJpeg(canvas, quality = 0.82) {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode the photo.'))),
      'image/jpeg', quality));
}
