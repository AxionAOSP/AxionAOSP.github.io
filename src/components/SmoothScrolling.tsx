"use client";

import { ReactLenis, type LenisRef } from "lenis/react";
import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

gsap.registerPlugin(ScrollTrigger);

interface SmoothScrollingProps {
  children: ReactNode;
}

function subscribePointer(): () => void {
  return () => undefined;
}

function getIsTouchSnapshot(): boolean {
  return (
    "ontouchstart" in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia("(pointer: coarse)").matches
  );
}

function getServerTouchSnapshot(): boolean {
  return false;
}

export default function SmoothScrolling({ children }: SmoothScrollingProps) {
  const lenisRef = useRef<LenisRef>(null);
  const isTouch = useSyncExternalStore(
    subscribePointer,
    getIsTouchSnapshot,
    getServerTouchSnapshot,
  );

  useEffect(() => {
    gsap.config({ force3D: true });
    ScrollTrigger.config({
      limitCallbacks: true,
      ignoreMobileResize: true,
    });

    if (!isTouch) {
      function update(time: number) {
        if (lenisRef.current?.lenis) {
          lenisRef.current.lenis.raf(time * 1000);
        }
      }

      gsap.ticker.add(update);
      gsap.ticker.lagSmoothing(0);

      return () => {
        gsap.ticker.remove(update);
      };
    }
  }, [isTouch]);

  if (isTouch) {
    return <>{children}</>;
  }

  return (
    <ReactLenis root ref={lenisRef} autoRaf={false} options={{ lerp: 0.1, duration: 1.5, smoothWheel: true }}>
      {children}
    </ReactLenis>
  );
}

