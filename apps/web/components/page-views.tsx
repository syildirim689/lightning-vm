"use client";
// Each page opened in the panel, for the activity log (written only while Settings -> Logging logs everything).
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';

// Not while the panel is not answering (lib/api.ts says so with lvm:api), and each page once, not again on a remount.
let up = true;
let last = '';
if (typeof window !== 'undefined') window.addEventListener('lvm:api', (e) => { up = (e as CustomEvent<boolean>).detail; });

// The page's own name (its heading), not the tab title (that is the panel's name with the unread count).
function pageName() {
  const h = document.querySelector('main h1')?.textContent?.trim();
  return (h || document.title.replace(/^\(\d+\+?\)\s*/, '')).slice(0, 200);
}

export default function PageViews() {
  const path = usePathname();
  const search = useSearchParams().toString();
  useEffect(() => {
    // After the page has set its title; a failure is not the person's concern.
    // Plain fetch, not apiFetch: a write through it would count the open forms' typing as saved.
    const where = path + (search ? `?${search}` : '');
    const t = setTimeout(() => {
      if (!up || where === last) return;
      last = where;
      void fetch('/api/activity/view', { method: 'POST', keepalive: true, headers: { 'x-lightning-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ path: where, title: pageName() }) }).catch(() => undefined);
    }, 800);
    return () => clearTimeout(t);
  }, [path, search]);
  return null;
}
