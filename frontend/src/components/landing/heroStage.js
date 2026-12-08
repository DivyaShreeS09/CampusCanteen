"use client";

// The posters are pre-sized stills cut from the clips, so plain <img> is used.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Icon from "@/components/icons";

// `start` and `end` are in seconds. The dosa clip uses only its best stretch:
// the fold being lifted, ending before a visible glitch at 4.8 s.
const SCENES = [
  { key: "biryani", label: "Biryani", start: 0, end: 8 },
  { key: "wok", label: "Wok noodles", start: 0, end: 8 },
  { key: "dosa", label: "Dosa", start: 1.2, end: 4.7 },
];
const FADE_SECONDS = 0.7;
const LOAD_AHEAD_SECONDS = 3;
const STILL_MS = 6000;
const file = (scene, suffix) => `/media/hero/${scene.key}${suffix}`;

// ── What this device and visitor can take ───────────────────────────────────
const QUERIES = ["(prefers-reduced-motion: reduce)", "(max-width: 700px)"];

function preference() {
  const [reduced, narrow] = QUERIES.map((q) => window.matchMedia(q).matches);
  if (reduced) return "reduced";
  const link = navigator.connection;
  const slow = link && (link.saveData || /(^|-)(2g|3g)$/.test(link.effectiveType || ""));
  // Small screens start with stills: the clips are several megabytes each.
  return slow || narrow ? "light" : "full";
}

function watchPreference(changed) {
  const lists = QUERIES.map((q) => window.matchMedia(q));
  lists.forEach((l) => l.addEventListener("change", changed));
  navigator.connection?.addEventListener?.("change", changed);
  return () => {
    lists.forEach((l) => l.removeEventListener("change", changed));
    navigator.connection?.removeEventListener?.("change", changed);
  };
}

const usePreference = () => useSyncExternalStore(watchPreference, preference, () => "unknown");

/** False while the element is scrolled away or the tab is hidden. */
function useOnScreen(ref) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    let inView = true;
    const update = () => setVisible(inView && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; update(); }, { threshold: 0.2 });
    observer.observe(ref.current);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [ref]);
  return visible;
}

export default function HeroStage({ children }) {
  const root = useRef(null);
  const videos = useRef([]);
  const bars = useRef([]);
  const env = usePreference();
  const onScreen = useOnScreen(root);

  const [scene, setScene] = useState({ index: 0, previous: null });
  const [choice, setChoice] = useState(null); // the visitor's own play or pause
  const [wanted, setWanted] = useState([0]); // scenes whose media may be fetched
  const [failed, setFailed] = useState([]);

  const playing = choice ?? (env === "full" || env === "light");
  // Stills unless the device suits video or the visitor pressed play.
  const useVideo = choice === true || env === "full";
  const { index } = scene;
  const next = (index + 1) % SCENES.length;
  const videoRunning = playing && useVideo && onScreen && !failed.includes(index);

  const want = useCallback((i) => setWanted((list) => (list.includes(i) ? list : [...list, i])), []);

  const show = useCallback((i) => {
    want(i);
    const video = videos.current[i];
    if (video?.readyState) video.currentTime = SCENES[i].start;
    setScene((s) => (s.index === i ? s : { index: i, previous: s.index }));
  }, [want]);

  // Play the current clip; stop the others once they have faded out.
  useEffect(() => {
    const current = videos.current[index];
    if (videoRunning) current?.play().catch((err) => { if (err.name === "NotAllowedError") setChoice(false); });
    else current?.pause();
    const timer = setTimeout(() => videos.current.forEach((v, i) => { if (v && i !== index) v.pause(); }), FADE_SECONDS * 1000);
    return () => clearTimeout(timer);
  }, [index, videoRunning, wanted]);

  // Drives the progress bar, fetches the following clip late, and moves on only
  // when that clip can play, so there is never a blank frame between them.
  useEffect(() => {
    if (!videoRunning) return undefined;
    let frame;
    const tick = () => {
      const video = videos.current[index];
      if (video?.readyState >= 2) {
        const { start, end } = SCENES[index];
        const at = video.currentTime;
        bars.current[index]?.style.setProperty("--progress", Math.min(1, Math.max(0, (at - start) / (end - start))));
        if (at >= end - LOAD_AHEAD_SECONDS) want(next);
        if (at >= end - FADE_SECONDS) {
          if (videos.current[next]?.readyState >= 3 || failed.includes(next)) return show(next);
          if (at >= end - 0.05) video.pause(); // hold this frame until the next is ready
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [videoRunning, index, next, failed, show, want]);

  // The same rotation with stills: small screens, slow links, or a clip that failed.
  const stillRunning = playing && onScreen && (!useVideo || failed.includes(index)) && env !== "reduced";
  useEffect(() => {
    if (!stillRunning) return undefined;
    const load = setTimeout(() => want(next), STILL_MS / 2);
    const move = setTimeout(() => show(next), STILL_MS);
    return () => { clearTimeout(load); clearTimeout(move); };
  }, [stillRunning, next, show, want]);

  return (
    <section ref={root} className={`hero ${scene.previous === null ? "" : "isChanging"}`} aria-labelledby="hero-title" data-scene={SCENES[index].key} data-media={useVideo ? "video" : "still"}>
      <div className="heroStage" aria-hidden="true">
        {SCENES.map((s, i) => wanted.includes(i) && (
          <div key={s.key} className={`heroLayer heroLayer-${s.key} ${i === index ? "isActive" : i === scene.previous ? "isPrevious" : ""} ${stillRunning ? "isDrifting" : ""}`}>
            <picture>
              <source media="(max-width: 700px)" srcSet={file(s, "-small.webp")} />
              <img src={file(s, ".webp")} alt="" width={1280} height={720} fetchPriority={i === 0 ? "high" : "low"} decoding="async"
                onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />
            </picture>
            {useVideo && !failed.includes(i) && (
              <video ref={(node) => { videos.current[i] = node; }} src={file(s, ".mp4")} muted playsInline preload="auto" disablePictureInPicture
                onLoadedMetadata={(e) => { e.currentTarget.currentTime = s.start; }}
                onPlaying={(e) => e.currentTarget.classList.add("hasFrame")}
                onError={() => setFailed((list) => [...list, i])} />
            )}
          </div>
        ))}
        <div className="heroShade" />
      </div>

      {children}

      <div className="heroControls">
        <button type="button" className="heroToggle" onClick={() => setChoice(!(playing && useVideo))}
          aria-label={playing && useVideo ? "Pause background video" : "Play background video"}>
          <Icon name={playing && useVideo ? "pause" : "play"} size={18} />
        </button>
        <div className="heroDots">
          {SCENES.map((s, i) => (
            <button key={s.key} type="button" className="heroDot" aria-current={i === index} aria-label={`Show ${s.label.toLowerCase()} scene`} onClick={() => show(i)}>
              <span ref={(node) => { bars.current[i] = node; }} key={i === index ? "on" : "off"} />
            </button>
          ))}
        </div>
        <p className="heroCaption"><strong>{SCENES[index].label}</strong> · Illustrative footage</p>
      </div>
    </section>
  );
}
