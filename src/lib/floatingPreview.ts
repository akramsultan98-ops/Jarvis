/**
 * Floating preview: an always-on-top mini camera view (with the gesture overlay) so you can watch
 * tracking while using other apps. Uses Document Picture-in-Picture where available (Chrome/Edge)
 * and falls back to video Picture-in-Picture of a composited canvas stream (Safari, Firefox*).
 */
export interface FloatingPreviewHandle {
  close: () => void;
}

interface Sources {
  video: HTMLVideoElement;
  overlay: HTMLCanvasElement;
  getStatus: () => string;
  onClose: () => void;
}

function drawComposite(ctx: CanvasRenderingContext2D, w: number, h: number, src: Sources) {
  const { video, overlay } = src;
  ctx.fillStyle = "#07090c";
  ctx.fillRect(0, 0, w, h);
  if (video.videoWidth) {
    const scale = Math.max(w / video.videoWidth, h / video.videoHeight);
    const dw = video.videoWidth * scale;
    const dh = video.videoHeight * scale;
    ctx.save();
    ctx.translate(w, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, (w - dw) / 2, (h - dh) / 2, dw, dh);
    ctx.restore();
    if (overlay.width) ctx.drawImage(overlay, (w - dw) / 2, (h - dh) / 2, dw, dh);
  }
  const status = src.getStatus();
  const size = Math.max(12, Math.round(w / 34));
  ctx.font = `600 ${size}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const tw = ctx.measureText(status).width;
  ctx.fillStyle = "rgba(8,12,16,0.75)";
  ctx.fillRect(size * 0.8, size * 0.8, tw + size * 1.6, size * 2);
  ctx.fillStyle = "#7cff96";
  ctx.fillText(status, size * 1.6, size * 1.8);
}

export function floatingPreviewSupported(): boolean {
  if (typeof window === "undefined") return false;
  return (
    "documentPictureInPicture" in window ||
    (!!document.pictureInPictureEnabled && "captureStream" in HTMLCanvasElement.prototype)
  );
}

type DocumentPiP = { requestWindow: (options: { width: number; height: number }) => Promise<Window> };

export async function openFloatingPreview(src: Sources): Promise<FloatingPreviewHandle> {
  const dpip = (window as unknown as { documentPictureInPicture?: DocumentPiP }).documentPictureInPicture;

  if (dpip) {
    const pip = await dpip.requestWindow({ width: 420, height: 260 });
    pip.document.title = "JARVIS Air";
    const style = pip.document.createElement("style");
    style.textContent =
      "html,body{margin:0;height:100%;background:#07090c;overflow:hidden}canvas{width:100%;height:100%;display:block}";
    pip.document.head.appendChild(style);
    const canvas = pip.document.createElement("canvas");
    pip.document.body.appendChild(canvas);
    const ctx = canvas.getContext("2d")!;
    let alive = true;
    const frame = () => {
      if (!alive) return;
      const w = Math.round(pip.innerWidth * pip.devicePixelRatio);
      const h = Math.round(pip.innerHeight * pip.devicePixelRatio);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      drawComposite(ctx, w, h, src);
      pip.requestAnimationFrame(frame);
    };
    frame();
    pip.addEventListener("pagehide", () => {
      alive = false;
      src.onClose();
    });
    return {
      close: () => {
        alive = false;
        pip.close();
      },
    };
  }

  if (!document.pictureInPictureEnabled) throw new Error("Floating preview is not supported in this browser.");
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 400;
  const ctx = canvas.getContext("2d")!;
  drawComposite(ctx, canvas.width, canvas.height, src);
  const timer = setInterval(() => drawComposite(ctx, canvas.width, canvas.height, src), 1000 / 30);
  const pipVideo = document.createElement("video");
  pipVideo.muted = true;
  pipVideo.playsInline = true;
  pipVideo.srcObject = canvas.captureStream(30);
  const cleanup = () => {
    clearInterval(timer);
    (pipVideo.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
    pipVideo.srcObject = null;
  };
  try {
    await pipVideo.play();
    await pipVideo.requestPictureInPicture();
  } catch (err) {
    cleanup();
    throw err;
  }
  pipVideo.addEventListener("leavepictureinpicture", () => {
    cleanup();
    src.onClose();
  });
  return {
    close: () => {
      if (document.pictureInPictureElement === pipVideo) void document.exitPictureInPicture();
      cleanup();
    },
  };
}
