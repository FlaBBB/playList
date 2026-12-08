import { useRef, useEffect, useCallback, useMemo, useState } from "react";
import { useMachine } from "@xstate/react";
import YouTube from "react-youtube";
import { socket } from "@/shared/lib/socket";
import { playbackMachine } from "@/machines/playbackMachine";
import { normalizeGain, resolveLoudness } from "@/shared/lib/loudness";
import { applyGain, watchAudioSettings } from "@/shared/lib/audioGraph";
import { fetchStream } from "@/shared/lib/preview";
import { useAudioStore } from "@/stores/audioStore";
import { setMediaSession, setMediaSessionPlaybackState } from "@/shared/lib/mediaSession";
import { MusicRoomView } from "../../shared/components/MusicRoomView";
import type { PlaybackControllerProps, PlayerRef } from "../types";

export function PlaybackController({
  roomId,
  nowPlaying,
  upNext,
  fullQueue,
  activePlayer,
  hasPreviousTrack,
  onPlayerReady,
  onPlayerEnd,
  onPrevious,
  onGoToSearch,
  togglePlayback,
  onRemoveTrack,
  onReorderTrack,
  removingTrackId,
}: PlaybackControllerProps) {
  const [playback, sendPlayback] = useMachine(playbackMachine);
  const isPlaying = playback.matches("playing");
  const currentTime = playback.context.currentTime;
  const duration = playback.context.duration;
  const progress = duration > 0 ? currentTime / duration : 0;
  const playerRefA = useRef<PlayerRef | null>(null);
  const playerRefB = useRef<PlayerRef | null>(null);
  const isPlayingRef = useRef(isPlaying);
  const streamUrlRef = useRef<string | null>(null);
  const streamFailedRef = useRef(false);
  const lastPlaybackSyncRef = useRef({ currentTime: 0, duration: 0, isPlaying: false });
  // One advance per track, so the end watchdog and YouTube's own `onEnd` cannot
  // both transition the room.
  const endedTrackRef = useRef<string | null>(null);

  // Background playback needs a media element: the browser suspends a YouTube
  // iframe when the tab hides or the screen locks, but never an <audio>. So the
  // stream is tried first and the iframe is only the fallback for videos whose
  // stream the Worker cannot resolve.
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [streamFailed, setStreamFailed] = useState(false);
  // The iframe cannot be started from a hidden tab without a gesture, so it is
  // only a fallback while the page is visible. Hidden tabs keep retrying the
  // direct stream instead of going silent behind an unstartable iframe.
  const [tabVisible, setTabVisible] = useState(() => document.visibilityState === "visible");
  const [trackLoudness, setTrackLoudness] = useState<number | null>(null);
  // The gain the current track asked for, kept so the normalization toggle can
  // re-apply it without re-measuring.
  const gainRef = useRef(1);
  const normalize = useAudioStore((state) => state.normalize);
  const streamIdRef = useRef<string | null>(null);
  // Which track the audio element is actually loaded with. The element keeps the
  // previous track's end state until the next stream URL arrives, so without this
  // the end-of-track poll can read "ended" for a track that is already gone and
  // advance a second time — skipping a song and draining the queue.
  const loadedTrackIdRef = useRef<string | null>(null);
  // Consecutive failed resolves for the current track, used to space out retries.
  const resolveFailuresRef = useRef(0);
  const lastResolveAtRef = useRef(0);
  const recoveryRef = useRef(false);
  // Last observed playback position, for the stall watchdog.
  const lastProgressRef = useRef({ at: 0, seenAt: Date.now() });

  const audioPlayer = useMemo<PlayerRef>(
    () => ({
      playVideo: () => {
        void audioRef.current?.play().catch((err: unknown) => {
          // Autoplay can still be refused on a hidden page. The visibility and
          // gesture listeners retry; announcing it is better than a silent UI.
          console.warn("[PLAYER] play was refused:", err);
        });
      },
      pauseVideo: () => {
        audioRef.current?.pause();
      },
      mute: () => {
        if (audioRef.current) audioRef.current.muted = true;
      },
      unMute: () => {
        if (audioRef.current) audioRef.current.muted = false;
      },
      getCurrentTime: () => audioRef.current?.currentTime ?? 0,
      getDuration: () => {
        const value = audioRef.current?.duration;
        return value && Number.isFinite(value) ? value : 0;
      },
      getPlayerState: () => {
        const audio = audioRef.current;
        if (!audio) return -1;
        if (audio.ended) return 0;
        return audio.paused ? 2 : 1;
      },
      seekTo: (seconds) => {
        const audio = audioRef.current;
        if (!audio) return;
        audio.currentTime = seconds;
      },
    }),
    [],
  );
  // Keep ref in sync for the interval closure
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    streamUrlRef.current = streamUrl;
  }, [streamUrl]);

  useEffect(() => {
    streamFailedRef.current = streamFailed;
  }, [streamFailed]);

  useEffect(() => {
    if (nowPlaying) sendPlayback({ type: "TRACK_LOADED" });
  }, [nowPlaying, sendPlayback]);

  useEffect(() => {
    endedTrackRef.current = null;
  }, [nowPlaying?.id]);

  // Keyed on the track, not the video: the same video twice in a row still has to
  // reload the element, or it stays on the first copy's end state.
  useEffect(() => {
    const videoId = nowPlaying?.youtubeId;
    streamIdRef.current = videoId ?? null;
    loadedTrackIdRef.current = null;
    resolveFailuresRef.current = 0;
    lastResolveAtRef.current = 0;
    if (!videoId) {
      setStreamUrl(null);
      setStreamFailed(false);
      setTrackLoudness(null);
      return;
    }

    let cancelled = false;
    setStreamUrl(null);
    setStreamFailed(false);
    setTrackLoudness(null);

    fetchStream(videoId)
      .then((data) => {
        if (cancelled) return;
        setStreamUrl(data.url);
        setTrackLoudness(data.loudnessLufs ?? null);
      })
      .catch((err) => {
        // YouTube challenges the Worker's address for some videos. Those still
        // play, through the iframe, just without the background behaviour.
        console.warn("[PLAYER] stream unavailable, using the iframe:", err);
        if (!cancelled) setStreamFailed(true);
      });

    return () => {
      cancelled = true;
    };
  }, [nowPlaying?.id]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !streamUrl) return;

    playerRefA.current = audioPlayer;
    playerRefB.current = audioPlayer;
    onPlayerReady("A", audioPlayer);
    onPlayerReady("B", audioPlayer);

    // A recovery has already loaded this URL and seeked back to where the track
    // was. Reloading it here would restart from zero, which is why a refused
    // stream made the track rewind instead of resume.
    //
    // Only for the track that is already loaded: a new track that happens to use
    // the same video must still start from the beginning, or it inherits the
    // previous track's position.
    const absolute = new URL(streamUrl, window.location.origin).href;
    const sameTrack = loadedTrackIdRef.current === nowPlaying?.id;
    if (sameTrack && audio.currentSrc === absolute) {
      return;
    }

    // A reload of a track that was already playing has to return to where it
    // was. This is the other half of the rewind: recovery and the resolve retry
    // both load a fresh source, which starts at zero, so the room jumped back to
    // the beginning of the track. A genuinely new track has nothing to restore,
    // and must not inherit the previous track's position.
    const reloading = sameTrack;
    const resumeAt = reloading ? lastProgressRef.current.at : 0;

    audio.src = streamUrl;
    audio.load();
    loadedTrackIdRef.current = nowPlaying?.id ?? null;

    if (reloading && resumeAt > 1) {
      const restore = () => {
        audio.removeEventListener("loadedmetadata", restore);
        if (streamIdRef.current !== videoId) return;
        const end = Number.isFinite(audio.duration) ? audio.duration : 0;
        audio.currentTime = end > 1 ? Math.min(resumeAt, end - 1) : resumeAt;
      };
      audio.addEventListener("loadedmetadata", restore);
    } else if (!reloading) {
      lastProgressRef.current = { at: 0, seenAt: Date.now() };
    }

    // The room was already playing, so the next track starts on its own. A
    // fresh page load waits for the host's first play, as browsers require.
    if (isPlayingRef.current) audioPlayer.playVideo();

    // Loudness correction, like Meiro's playbackVolume. YouTube's own measurement
    // arrives with the stream, so this is applied immediately; the decode fallback
    // only runs for tracks where the field was absent.
    const videoId = streamIdRef.current;
    if (videoId) {
      void resolveLoudness(videoId, streamUrl, trackLoudness).then((loudness) => {
        // The track may have changed while a slice was being analysed.
        if (streamIdRef.current !== videoId) return;
        gainRef.current = normalizeGain(loudness);
        applyGain(audio, useAudioStore.getState().normalize ? gainRef.current : 1);
      });
    }
  }, [streamUrl, trackLoudness, audioPlayer, onPlayerReady, nowPlaying?.id]);

  // Warm the next track while this one still plays. Resolving costs a player
  // round trip, and the next transition happens with no one watching; having the
  // URL already cached is what keeps that gap short on a backgrounded tab.
  useEffect(() => {
    if (!streamUrl || !upNext || upNext.id === nowPlaying?.id) return;
    void fetchStream(upNext.youtubeId).catch(() => {});
  }, [streamUrl, upNext, nowPlaying?.id]);

  /**
   * Re-resolve the current track and resume where it was.
   *
   * Signed stream URLs expire and the media server starts refusing them, and a
   * long session outlives them. Without this the element dies mid-track and the
   * room goes quiet until someone reloads, which is the failure a host sees as
   * "it stopped after a while".
   */
  const recoverStream = useCallback(async () => {
    const audio = audioRef.current;
    const videoId = streamIdRef.current;
    if (!audio || !videoId || recoveryRef.current) return;

    recoveryRef.current = true;

    // Where to resume. The element's own clock is not trustworthy here: a stream
    // that errors resets `currentTime` to 0 before this runs, so resuming from it
    // restarted the track from the beginning — the rewind the host saw. The
    // watchdog records the last position that actually played, which is the
    // position to return to.
    const known = lastProgressRef.current.at;
    const local = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const resumeAt = Math.max(known, local);

    try {
      // Keep playing what is already loaded when possible. Reloading the source
      // is what restarted the track, and most stalls are a paused element rather
      // than a dead URL.
      if (audio.readyState >= 2) {
        const end = Number.isFinite(audio.duration) ? audio.duration : 0;
        audio.currentTime = end > 1 ? Math.min(resumeAt, end - 1) : resumeAt;
        if (isPlayingRef.current) {
          await audio.play().catch(() => {});
          if (!audio.paused) return;
        }
      }

      // The URL itself is dead. The proxy re-resolves on a refusal, so the cached
      // one is worth a try before asking for a fresh resolve: a fresh resolve
      // costs a YouTube call, and asking too often is what gets refused.
      let resolved;
      try {
        resolved = await fetchStream(videoId);
      } catch {
        resolved = await fetchStream(videoId, true);
      }
      const { url } = resolved;
      if (streamIdRef.current !== videoId) return;

      // The same URL is the common case, because the resolve is cached. Reloading
      // an unchanged source resets the element to zero, and `setStreamUrl` with
      // the same value changes no React state, so nothing restored the position
      // afterwards — that is the rewind. When the source is unchanged, just put
      // the clock back and play.
      const absolute = new URL(url, window.location.origin).href;
      // A dead element has to be reloaded even for the same URL: `play()` on an
      // errored source does nothing, so the position would never come back.
      if (!audio.error && audio.currentSrc === absolute) {
        // Only move the clock when the element has metadata to seek within;
        // writing it earlier is clamped to zero, which loses the position. The
        // watchdog keeps the last good position, so the next attempt restores it.
        if (audio.readyState >= 1) {
          const end = Number.isFinite(audio.duration) ? audio.duration : 0;
          audio.currentTime = end > 1 ? Math.min(resumeAt, end - 1) : resumeAt;
        }
        if (isPlayingRef.current) void audio.play().catch(() => {});
        return;
      }

      // Seek inside the metadata handler, and attach it before loading: a source
      // that comes from the cache can fire `loadedmetadata` during `load()`, and
      // a listener added afterwards never sees it, so the position was lost.
      const seekToResume = () => {
        const end = Number.isFinite(audio.duration) ? audio.duration : 0;
        audio.currentTime = end > 1 ? Math.min(resumeAt, end - 1) : resumeAt;
      };
      const loaded = new Promise<void>((resolve) => {
        const settle = () => {
          audio.removeEventListener("loadedmetadata", onMeta);
          resolve();
        };
        const onMeta = () => {
          seekToResume();
          settle();
        };
        audio.addEventListener("loadedmetadata", onMeta);
        // If metadata never arrives the source is dead; leave the position alone
        // rather than writing it to an element that cannot take it.
        setTimeout(settle, 8000);
      });

      audio.src = url;
      audio.load();
      // Already buffered: the metadata event has been and gone.
      if (audio.readyState >= 1) seekToResume();

      await loaded;

      if (isPlayingRef.current) void audio.play().catch(() => {});
      setStreamUrl(url);
      setStreamFailed(false);
    } catch (err) {
      // Out of options for the element; the iframe still plays this video.
      console.warn("[PLAYER] recovery failed, using the iframe:", err);
      setStreamFailed(true);
    } finally {
      recoveryRef.current = false;
    }
  }, []);

  // The equalizer is per device, so it is applied to this element as the settings
  // change rather than being carried through the room.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    return watchAudioSettings(audio);
  }, []);

  useEffect(() => {
    const audio = audioRef.current;
    if (audio) applyGain(audio, normalize ? gainRef.current : 1);
  }, [normalize]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !streamUrl || streamFailed) return;
    if (isPlaying) audioPlayer.playVideo();
    else if (playback.matches("paused")) audioPlayer.pauseVideo();
  }, [isPlaying, streamUrl, streamFailed, audioPlayer, playback]);

  const emitPlaybackSync = useCallback(
    (ref: PlayerRef, isImmediate = false, forcedPlaying?: boolean) => {
      const ct = ref.getCurrentTime();
      const dur = ref.getDuration();
      if (dur <= 0) return;

      const playing = forcedPlaying ?? isPlayingRef.current;
      const last = lastPlaybackSyncRef.current;
      const shouldSync =
        isImmediate ||
        last.isPlaying !== playing ||
        Math.abs(last.currentTime - ct) >= 3 ||
        Math.abs(last.duration - dur) >= 1;

      if (!shouldSync) return;

      lastPlaybackSyncRef.current = { currentTime: ct, duration: dur, isPlaying: playing };
      socket.emit("sync_playback", { roomId, currentTime: ct, duration: dur, isPlaying: playing });
    },
    [roomId],
  );

  // Poll timing for local UI every 1s, but broadcast only on coarse drift/state changes.
  useEffect(() => {
    if (!roomId) return;

    const syncInterval = setInterval(() => {
      const ref = activePlayer === "A" ? playerRefA.current : playerRefB.current;
      if (!ref) return;
      try {
        const ct = ref.getCurrentTime();
        const dur = ref.getDuration();
        if (dur > 0) {
          sendPlayback({
            type: "SYNC_TICK",
            currentTime: ct,
            duration: dur,
            isPlaying: isPlayingRef.current,
          });
          emitPlaybackSync(ref);
        }
      } catch {
        // Player not ready yet
      }
    }, 1000);

    return () => clearInterval(syncInterval);
  }, [roomId, activePlayer, emitPlaybackSync, sendPlayback]);

  const handleTogglePlay = useCallback(() => {
    const ref = playerRefA;

    if (isPlaying) {
      sendPlayback({ type: "PAUSE" });
      togglePlayback(false);
      if (ref.current) {
        ref.current.pauseVideo();
        emitPlaybackSync(ref.current, true, false);
      }
    } else {
      sendPlayback({ type: "PLAY" });
      togglePlayback(true);
      if (ref.current) {
        ref.current.playVideo();
        emitPlaybackSync(ref.current, true, true);
      }
    }
  }, [isPlaying, activePlayer, sendPlayback, togglePlayback, emitPlaybackSync]);

  const handleSeek = useCallback(
    (value: number, committed: boolean) => {
      const player = playerRefA.current;
      if (!player) return;

      const duration = player.getDuration();
      if (!Number.isFinite(duration) || duration <= 0) return;

      const target = value * duration;
      // The wave follows the drag; the player follows on release, so a drag
      // does not thrash it with seeks.
      sendPlayback({ type: "SYNC_TICK", currentTime: target, duration, isPlaying });
      if (!committed) return;

      player.seekTo(target, true);
      emitPlaybackSync(player, true, isPlaying);
    },
    [emitPlaybackSync, isPlaying, sendPlayback],
  );

  const handlePlayerPlay = useCallback(
    (ref: React.MutableRefObject<PlayerRef | null>) => {
      sendPlayback({ type: "PLAY" });
      togglePlayback(true);
      if (ref.current) {
        emitPlaybackSync(ref.current, true, true);
      }
    },
    [sendPlayback, togglePlayback, emitPlaybackSync],
  );

  const handlePlayerPause = useCallback(
    (ref: React.MutableRefObject<PlayerRef | null>) => {
      sendPlayback({ type: "PAUSE" });
      togglePlayback(false);
      if (ref.current) {
        emitPlaybackSync(ref.current, true, false);
      }
    },
    [sendPlayback, togglePlayback, emitPlaybackSync],
  );

  /** Advances the queue, without the guards that stop a double advance. */
  const advanceTrack = useCallback(() => {
    endedTrackRef.current = nowPlaying?.id ?? null;
    sendPlayback({ type: "TRACK_ENDED" });
    onPlayerEnd()
      .then((advanced) => {
        sendPlayback(
          advanced ? { type: "NEXT_RESOLVED" } : { type: "NEXT_FAILED", error: "No next track" },
        );
      })
      .catch((error: unknown) => {
        sendPlayback({
          type: "NEXT_FAILED",
          error: error instanceof Error ? error.message : "Failed to skip track",
        });
      });
  }, [onPlayerEnd, sendPlayback, nowPlaying?.id]);

  const handleTrackEnd = useCallback(() => {
    if (playback.matches("transitioning")) return;
    // The previous track's `ended` can arrive after the next one is already in
    // `nowPlaying`. Acting on it advances a second time and skips a song.
    if (loadedTrackIdRef.current !== nowPlaying?.id) return;
    if (endedTrackRef.current === nowPlaying?.id) return;
    advanceTrack();
  }, [advanceTrack, playback, nowPlaying?.id]);

  // A hidden tab throttles the iframe and can swallow `onEnd`, which leaves the
  // room silent on the last frame. Poll the player state so the queue advances
  // anyway; `endedTrackRef` keeps this from racing YouTube's own event.
  //
  // There is deliberately no forced retry here. If the acknowledgement is lost,
  // the server's `now_playing_updated` broadcast still arrives and moves the
  // player machine back to `playing`. Calling advance again on a timer used to
  // skip a song whenever a reply was merely slow.
  useEffect(() => {
    const timer = setInterval(() => {
      if (!isPlayingRef.current) return;
      // The element is still holding the previous track: nothing to decide yet.
      if (loadedTrackIdRef.current !== nowPlaying?.id) return;
      const player = (activePlayer === "A" ? playerRefA : playerRefB).current;
      if (!player) return;

      const state = player.getPlayerState();
      const duration = player.getDuration();
      const atEnd =
        state === 0 || (state === 1 && duration > 0 && player.getCurrentTime() >= duration - 0.75);
      if (atEnd) handleTrackEnd();
    }, 3000);
    return () => clearInterval(timer);
  }, [activePlayer, handleTrackEnd, nowPlaying?.id]);

  /**
   * The watchdog. A stream that has been refused, or a page that slept, leaves
   * the element "playing" while its clock stands still; that is the one signal
   * that distinguishes a dead stream from a quiet passage.
   */
  useEffect(() => {
    const timer = setInterval(() => {
      const audio = audioRef.current;
      if (!audio || recoveryRef.current) return;

      // Nothing resolved for this track: the iframe fallback cannot be relied on
      // to start without a gesture, so the room went silent until a reload. Keep
      // asking for a stream instead — a refusal is usually momentary.
      if (!streamUrl) {
        const videoId = streamIdRef.current;
        if (!videoId || !isPlayingRef.current) return;

        // Back off between attempts, and do not ask for a fresh resolve every
        // time. Hammering the resolver is what makes it refuse: it is rate
        // limited per client, and a refusal loop turns one slow track into a
        // room that skips through its queue.
        const failures = resolveFailuresRef.current;
        const wait = Math.min(3000 * 2 ** failures, 30_000);
        if (Date.now() - lastResolveAtRef.current < wait) return;
        lastResolveAtRef.current = Date.now();
        // Only skip the cache once a plain attempt has already failed.
        void fetchStream(videoId, failures >= 2)
          .then((data) => {
            if (streamIdRef.current !== videoId) return;
            console.warn("[PLAYER] stream resolved on retry");
            resolveFailuresRef.current = 0;
            setStreamUrl(data.url);
            setTrackLoudness(data.loudnessLufs ?? null);
            setStreamFailed(false);
          })
          .catch(() => {
            // Never advance from here. A refusal is usually momentary — YouTube
            // answers the same video on the next try — so skipping on it took
            // songs out of the room that would have played. The track stays put
            // and the next attempt retries it.
            resolveFailuresRef.current += 1;
          });
        return;
      }

      if (!isPlayingRef.current) {
        lastProgressRef.current.seenAt = Date.now();
        return;
      }

      // Only forward movement is progress. A failing stream resets the element's
      // clock to zero, and treating that jump backwards as movement recorded 0 as
      // the last position — so recovery then "resumed" at the start of the track.
      // That is the rewind.
      if (audio.currentTime > lastProgressRef.current.at + 0.25) {
        lastProgressRef.current = { at: audio.currentTime, seenAt: Date.now() };
        return;
      }

      // Paused with the room playing, or the clock has not moved for 8s.
      if (audio.paused || Date.now() - lastProgressRef.current.seenAt > 8000) {
        // A paused element with a usable source is a resume, not a dead stream.
        // Re-resolving would only restart it from the synced position, and a
        // refused play leaves the room silent until someone reloads.
        if (audio.paused && audio.readyState >= 2 && !audio.ended) {
          void audio.play().catch(() => void recoverStream());
          lastProgressRef.current = { at: audio.currentTime, seenAt: Date.now() };
          return;
        }
        void recoverStream();
      }
    }, 4000);

    return () => clearInterval(timer);
  }, [streamUrl, recoverStream]);

  // The lock-screen player. This is what keeps the host's audio alive when the
  // screen turns off: the OS keeps a page with an active media session, and its
  // pause button routes back through the same handler as the disc.
  useEffect(() => {
    setMediaSession(nowPlaying ?? null, {
      onPlay: () => {
        if (!isPlayingRef.current) handleTogglePlay();
      },
      onPause: () => {
        if (isPlayingRef.current) handleTogglePlay();
      },
      onNext: handleTrackEnd,
    });
  }, [nowPlaying, handleTogglePlay, handleTrackEnd]);

  useEffect(() => {
    setMediaSessionPlaybackState(isPlaying);
  }, [isPlaying]);

  // Safari and Chrome can refuse to start the freshly mounted iframe while the
  // tab is hidden, and a hidden page can refuse `audio.play()`. Resume both when
  // the tab becomes visible, and let the next tap rescue a blocked autoplay.
  useEffect(() => {
    const onVisible = () => {
      const visible = document.visibilityState === "visible";
      setTabVisible(visible);
      if (!visible || !isPlayingRef.current) return;

      const player = (activePlayer === "A" ? playerRefA : playerRefB).current;
      if (player && player.getPlayerState() !== 1) player.playVideo();

      const audio = audioRef.current;
      if (
        audio &&
        streamUrlRef.current &&
        !streamFailedRef.current &&
        audio.paused &&
        audio.readyState >= 2 &&
        !audio.ended
      ) {
        void audio.play().catch(() => {});
      }
    };

    const onGesture = () => {
      if (!isPlayingRef.current) return;
      const audio = audioRef.current;
      if (
        audio &&
        streamUrlRef.current &&
        !streamFailedRef.current &&
        audio.paused &&
        audio.readyState >= 2 &&
        !audio.ended
      ) {
        void audio.play().catch(() => {});
      }
    };

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pointerdown", onGesture);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pointerdown", onGesture);
    };
  }, [activePlayer]);

  return (
    <section className="w-full h-full">
      {/* The stream player. A media element is the only kind the browser keeps
          running when the tab is hidden or the screen locks, which is what the
          host needs. Both refs point at it, because the dashboard still tracks
          an A/B "active player". */}
      <audio
        ref={audioRef}
        preload="auto"
        className="hidden"
        onEnded={handleTrackEnd}
        onPlay={() => {
          if (streamIdRef.current) handlePlayerPlay({ current: audioPlayer });
        }}
        // Deliberately no onPause report. A source swap, a seek, a route change
        // and a buffering stall all fire `pause`; reporting them told the room it
        // had been paused, which then paused the element itself. The host's own
        // controls and the lock-screen action are the only pause sources that
        // should move the room.
        onError={() => {
          // The URL resolved but the media server refused it, which usually means
          // the signature expired. Re-resolve once before giving up on the
          // element; the iframe is the last resort, not the first answer.
          if (!streamIdRef.current) return;
          void recoverStream();
        }}
      />

      {/* Fallback for videos whose stream the Worker cannot resolve. It always
          plays, but the browser may suspend it in a hidden tab. */}
      {streamFailed && nowPlaying && tabVisible ? (
        <div
          className="absolute pointer-events-none"
          style={{ left: "-9999px", width: "640px", height: "390px" }}
        >
          <YouTube
            videoId={nowPlaying.youtubeId}
            opts={{ playerVars: { autoplay: 1, controls: 0, origin: window.location.origin } }}
            onReady={(e) => {
              const player = e.target as unknown as PlayerRef;
              playerRefA.current = player;
              playerRefB.current = player;
              onPlayerReady("A", player);
              onPlayerReady("B", player);
              // The fallback starts from the beginning, which restarted the track
              // whenever the stream was refused mid-song. It has to pick up where
              // the audio element left off.
              const resumeAt = lastProgressRef.current.at;
              if (resumeAt > 1) player.seekTo(resumeAt, true);
              if (isPlayingRef.current) player.playVideo();
            }}
            onEnd={handleTrackEnd}
            onPlay={() => handlePlayerPlay(playerRefA)}
            onPause={() => {
              // The iframe reports a pause as its video ends on some browsers.
              // That is an advance, not the host stopping the room.
              if (playerRefA.current?.getPlayerState() === 0) return;
              handlePlayerPause(playerRefA);
            }}
          />
        </div>
      ) : null}

      <MusicRoomView
        roomId={roomId}
        nowPlaying={nowPlaying}
        queue={fullQueue ?? []}
        isPlaying={isPlaying}
        progress={progress}
        currentTime={currentTime}
        duration={duration}
        role="admin"
        onSkip={handleTrackEnd}
        hasPreviousTrack={hasPreviousTrack}
        onPrevious={() => {
          if (!hasPreviousTrack || playback.matches("previousLoading")) return;
          sendPlayback({ type: "PREVIOUS_REQUESTED" });
          onPrevious()
            .then((moved) => {
              sendPlayback(
                moved
                  ? { type: "PREVIOUS_RESOLVED" }
                  : { type: "PREVIOUS_FAILED", error: "No previous track" },
              );
            })
            .catch((error: unknown) => {
              sendPlayback({
                type: "PREVIOUS_FAILED",
                error: error instanceof Error ? error.message : "Failed to load previous track",
              });
            });
        }}
        onTogglePlay={handleTogglePlay}
        onSeek={handleSeek}
        onGoToSearch={onGoToSearch}
        onRemoveTrack={onRemoveTrack}
        onReorderTrack={onReorderTrack}
        removingTrackId={removingTrackId}
      />

      {/* Removed restrictive spinner overlay to allow interaction with dashboard tabs */}
    </section>
  );
}
