import React, { useEffect, useState } from 'react';
import { Logo } from './Logo';
import { SocialIcons } from './Header';
import { MapPin, Phone, Mail, ArrowUpRight } from 'lucide-react';

import { SiteBranding } from '../types';

interface FooterProps {
  setCurrentPage: (page: string) => void;
  openCallbackModal: () => void;
  branding?: SiteBranding | null;
}

export const Footer: React.FC<FooterProps> = ({
  setCurrentPage,
  openCallbackModal,
  branding,
}) => {
  const [termsOpen, setTermsOpen] = useState(false);
  const [terms, setTerms] = useState<Array<{ id: string; title: string; description: string; displayOrder: number; isActive: boolean }>>([]);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/terms-and-conditions', { signal: controller.signal, headers: { Accept: 'application/json' } })
      .then((response) => response.ok ? response.json() : Promise.reject(new Error('Unable to load terms')))
      .then((data) => {
        if (Array.isArray(data?.termsAndConditions)) setTerms(data.termsAndConditions);
      })
      .catch(() => setTerms([]));
    return () => controller.abort();
  }, []);
  const whatsappMessage = [
    "Hello Uptrend's English Academy,",
    'I would like to know more about your English training programs.',
    'Please share the details. Thank you.',
  ].join('\n');

  const handleNav = (page: string) => {
    setCurrentPage(page);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <footer className="bg-slate-950 text-slate-300 pt-16 pb-12 border-t border-slate-800">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-12 mb-12">
          {/* Column 1: Brand & Purpose */}
          <div className="space-y-4">
            <div className="flex justify-start">
              <Logo
                variant="white"
              size="lg"
              logoUrl={branding?.footer_logo_url || branding?.logo_url}
                altText={branding?.main_logo_alt || branding?.logo_alt}
              />
            </div>
            <p className="text-sm text-slate-400 leading-relaxed pt-2">
              Davangere’s dedicated training center for spoken English, grammar fundamentals, and professional communication skills. 25+ years of empowering confident speakers.
            </p>
            <div className="pt-2">
              <button
                onClick={openCallbackModal}
                className="inline-flex items-center gap-2 text-xs font-semibold px-3 py-1.5 rounded-md bg-orange-600 hover:bg-orange-500 text-white transition-colors cursor-pointer"
              >
                <span>Request a Callback</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Column 2: Navigation Links */}
          <div>
            <h4 className="text-white text-sm font-bold uppercase tracking-wider mb-4 border-l-2 border-orange-500 pl-2">
              Quick Links
            </h4>
            <ul className="space-y-2 text-sm">
              <li>
                <button
                  onClick={() => handleNav('home')}
                  className="hover:text-orange-400 transition-colors text-slate-400"
                >
                  Home
                </button>
              </li>
              <li>
                <button
                  onClick={() => handleNav('about')}
                  className="hover:text-orange-400 transition-colors text-slate-400"
                >
                  About Us & Philosophy
                </button>
              </li>
              <li>
                <button
                  onClick={() => handleNav('programs')}
                  className="hover:text-orange-400 transition-colors text-slate-400"
                >
                  English Programs
                </button>
              </li>
              <li>
                <button
                  onClick={() => handleNav('media')}
                  className="hover:text-orange-400 transition-colors text-slate-400"
                >
                  Media & Testimonials
                </button>
              </li>
              <li>
                <button
                  onClick={() => handleNav('faqs')}
                  className="hover:text-orange-400 transition-colors text-slate-400"
                >
                  FAQs
                </button>
              </li>
              <li>
                <button
                  onClick={() => handleNav('contact')}
                  className="hover:text-orange-400 transition-colors text-slate-400"
                >
                  Contact & Location
                </button>
              </li>
              <li>
                <button
                  onClick={() => handleNav('apply')}
                  className="text-emerald-400 font-semibold hover:text-emerald-300 transition-colors"
                >
                  Apply for Admission →
                </button>
              </li>
            </ul>
          </div>

          {/* Column 3: Contact Details */}
          <div>
            <h4 className="text-white text-sm font-bold uppercase tracking-wider mb-4 border-l-2 border-emerald-500 pl-2">
              Contact Academy
            </h4>
            <ul className="space-y-3 text-sm text-slate-400">
              <li className="flex items-start gap-3">
                <MapPin className="w-5 h-5 text-orange-400 shrink-0 mt-0.5" />
                <span className="leading-snug">
                  #259/1A1, Devi Building, 2nd Floor, Ram And Co Circle, opposite Ganesha Temple, above Sangeetha Mobiles, Prince Jayachamaraja Wodeyar, Davangere, Karnataka 577002, India
                </span>
              </li>
              <li className="flex items-center gap-3">
                <Phone className="w-4 h-4 text-emerald-400 shrink-0" />
                <a href="tel:+919008000211" className="hover:text-white transition-colors">
                  +91 900 8000 211
                </a>
              </li>
              <li className="flex items-center gap-3">
                <a
                  href={`https://wa.me/919008000211?text=${encodeURIComponent(whatsappMessage)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="Chat with Uptrend's English Academy on WhatsApp"
                  className="inline-flex min-h-11 items-center gap-3 rounded-md text-emerald-400 transition-colors hover:text-emerald-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    className="h-5 w-5 shrink-0"
                  >
                    <path
                      d="M20.1 11.8a8.1 8.1 0 0 1-12 7.1L3 20l1.2-5A8.1 8.1 0 1 1 20.1 11.8Z"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    <path
                      d="M8.2 7.6c.2-.4.4-.4.7-.4h.5c.2 0 .4.1.5.4l.7 1.7c.1.2.1.4 0 .6l-.5.7c-.2.2-.2.4-.1.6.5.9 1.2 1.6 2.1 2.1.2.1.4.1.6-.1l.7-.5c.2-.1.4-.1.6 0l1.7.7c.3.1.4.3.4.5v.5c0 .3 0 .5-.4.7-.5.3-1.1.5-1.7.4-1.1-.2-2.4-.8-3.7-2.1-1.3-1.3-1.9-2.6-2.1-3.7-.1-.6.1-1.2.4-1.7Z"
                      fill="currentColor"
                    />
                  </svg>
                  <span className="text-sm">Chat with us on WhatsApp</span>
                </a>
              </li>
              <li className="flex items-center gap-3">
                <Mail className="w-4 h-4 text-orange-400 shrink-0" />
                <a href="mailto:uptrendsinstitute@gmail.com" className="hover:text-white transition-colors">
                  uptrendsinstitute@gmail.com
                </a>
              </li>
            </ul>
            <div className="mt-5">
              <h5 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-300">
                Follow Us
              </h5>
              <SocialIcons
                idPrefix="footer"
                navClassName="gap-2 sm:gap-3"
                linkSizeClassName="h-11 w-11"
                iconSizeClassName="h-6 w-6"
              />
            </div>
          </div>

          {/* Column 4: Regular Hours */}
          <div>
            <h4 className="text-white text-sm font-bold uppercase tracking-wider mb-4 border-l-2 border-orange-500 pl-2">
              Regular Hours
            </h4>
            <div className="rounded-xl border border-[#123B78]/50 bg-[#123B78]/15 p-3">
              <div className="space-y-1">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 border-b border-slate-700/70 py-2.5 text-xs sm:gap-2 lg:text-[11px] lg:tracking-tight">
                  <span className="font-medium text-slate-300">Monday – Saturday</span>
                  <span className="whitespace-nowrap text-right font-semibold text-[#FE8101]">
                    8:00 AM – 8:30 PM
                  </span>
                </div>
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 py-2.5 text-xs sm:gap-2 lg:text-[11px] lg:tracking-tight">
                  <span className="font-medium text-slate-300">Sunday</span>
                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-right font-medium text-slate-200">
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#DC2626]" />
                    Closed
                  </span>
                </div>
              </div>
              <p className="mt-2 border-t border-slate-700/50 pt-3 text-[11px] leading-relaxed text-slate-400">
                Regular academy hours may vary on holidays.
              </p>
            </div>
          </div>
        </div>

        {/* Bottom Bar */}
        <div className="pt-8 mt-8 border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between text-xs text-slate-500 gap-4">
          <p>© {new Date().getFullYear()} Uptrend’s English Academy. All rights reserved. Davangere, Karnataka.</p>
          <div className="flex items-center gap-6">
            {terms.length > 0 && (
              <button type="button" onClick={() => setTermsOpen(true)} className="text-slate-400 underline-offset-4 hover:text-orange-400 hover:underline">
                Terms &amp; Conditions
              </button>
            )}
            <span>English Language School & Spoken English Training Center</span>
            <span className="text-slate-700">|</span>
            <span className="flex items-center gap-1 text-slate-400">
              Built with excellence for Davangere
            </span>
          </div>
        </div>
      </div>
      {termsOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="public-terms-title" onMouseDown={(event) => { if (event.target === event.currentTarget) setTermsOpen(false); }}>
          <article className="max-h-[calc(100dvh-2rem)] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white p-5 text-slate-800 shadow-2xl sm:p-8">
            <header className="flex items-start justify-between gap-4 border-b border-orange-200 pb-4">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[.16em] text-orange-700">Uptrend's English Academy</p>
                <h2 id="public-terms-title" className="mt-1 text-xl font-extrabold text-[#123B78]">Terms &amp; Conditions</h2>
              </div>
              <button type="button" onClick={() => setTermsOpen(false)} className="min-h-10 shrink-0 rounded-lg border border-slate-300 px-3 font-bold text-slate-700">Close</button>
            </header>
            <ol className="kannada-content mt-5 space-y-5">
              {terms.map((term, index) => (
                <li key={term.id} className="text-sm leading-7">
                  {term.title.trim() && <h3 className="mb-1 font-bold text-[#123B78]">{index + 1}. {term.title}</h3>}
                  <p className="whitespace-pre-wrap">{term.title.trim() ? term.description : `${index + 1}. ${term.description}`}</p>
                </li>
              ))}
            </ol>
          </article>
        </div>
      )}
    </footer>
  );
};
