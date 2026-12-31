"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, useEffect } from "react";
import { Menu, X } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";

const FOCUS_RING_CLASS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-axion-accent)]";

const NAV_LINK_CLASS =
  `inline-flex items-center py-1.5 rounded-sm text-sm font-medium transition-colors ${FOCUS_RING_CLASS}`;

export default function Navbar() {
  const pathname = usePathname();
  const [scrolled, setScrolled] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    const handleScroll = () => {
      setScrolled(window.scrollY > 50);
    };
    window.addEventListener("scroll", handleScroll);
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  const navLinks = [
    { name: "Home", href: "/" },
    { name: "Team", href: "/contributors" },
    { name: "Blog", href: "/blog" },
    { name: "Research", href: "/research" },
    { name: "Changelog", href: "/changelog" },
  ];

  const isHome = pathname === "/";


  let navContainerClasses = "fixed top-0 inset-x-0 z-50 transition-all duration-300 px-6 ";
  if (isHome && scrolled) {
    navContainerClasses += "-translate-y-full opacity-0 pointer-events-none";
  } else if (scrolled) {
    navContainerClasses += "py-4 translate-y-0 opacity-100";
  } else {
    navContainerClasses += "py-6 translate-y-0 opacity-100";
  }

  return (
    <header className={navContainerClasses}>
      {/* Background layer to animate opacity instead of backdrop-filter to prevent browser rendering glitches */}
      <div 
        className={`absolute inset-0 bg-[#0a0706]/80 backdrop-blur-xl border-b border-white/10 transition-opacity duration-300 -z-10 ${
          scrolled && !isHome ? "opacity-100" : "opacity-0"
        }`} 
      />
      
      <div className="max-w-7xl mx-auto w-full flex items-center justify-between h-full">
        {/* Logo */}
        <Link href="/" className="flex items-center gap-3">
          <img src="/logo.svg" alt="Axion OS Logo" className="w-8 h-8" />
          <span className="text-white font-bold text-xl tracking-tight">Axion OS</span>
        </Link>

        <div className="hidden md:flex items-center md:gap-5 lg:gap-8">
          <nav className="flex items-center md:gap-5 lg:gap-8">
            {navLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className={`${NAV_LINK_CLASS} ${
                  pathname === link.href
                    ? "text-white"
                    : "text-white/60 hover:text-white"
                }`}
              >
                {link.name}
              </Link>
            ))}
          </nav>

          <Link
            href="/download"
            className="px-5 py-2 bg-[var(--color-axion-accent)] hover:bg-[var(--color-axion-accent-hover)] text-[#100B09] text-xs font-bold uppercase tracking-wider rounded-full shadow-[0_0_15px_rgba(255,100,0,0.2)] hover:shadow-[0_0_25px_rgba(255,100,0,0.4)] transition-all duration-300 hover:scale-[1.03]"
          >
            Download
          </Link>
        </div>

        {/* Mobile Menu Toggle */}
        <button
          type="button"
          className={`md:hidden inline-flex items-center justify-center min-h-11 min-w-11 -mr-2 rounded-lg text-white ${FOCUS_RING_CLASS}`}
          onClick={() => {
            setMobileMenuOpen(!mobileMenuOpen);
          }}
          aria-label="Toggle mobile menu"
        >
          {mobileMenuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
        </button>
      </div>

      <AnimatePresence>
        {mobileMenuOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0, paddingTop: 0, paddingBottom: 0, pointerEvents: "none" }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
            className="absolute top-full left-0 w-full max-h-[calc(100dvh-5.75rem)] overflow-y-auto hide-scrollbar bg-black/95 backdrop-blur-3xl border-b border-white/10 flex flex-col md:hidden py-5 px-6 gap-2"
          >
            {navLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                onClick={() => setMobileMenuOpen(false)}
                className={`min-h-11 flex items-center rounded-sm text-lg font-medium transition-colors ${FOCUS_RING_CLASS} ${
                  pathname === link.href
                    ? "text-white"
                    : "text-white/60"
                }`}
              >
                {link.name}
              </Link>
            ))}

            <Link
              href="/download"
              onClick={() => setMobileMenuOpen(false)}
              className="mt-2 w-full py-3 text-center bg-[var(--color-axion-accent)] text-[#100B09] font-bold text-sm uppercase tracking-widest rounded-xl shadow-[0_0_20px_rgba(255,100,0,0.15)] block"
            >
              Download
            </Link>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}
