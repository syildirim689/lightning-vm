"use client";
// Each page opened in the panel, for the activity log (written only while Settings -> Logging logs everything).
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';

export default function PageViews() {
  const path = usePathname();
  const search = useSearchParams().toString();
  useEffect(() => {
    // After the page has set its title; a failure is not the person's concern.
    // Plain fetch, not apiFetch: a write through it would count the open forms' typing as saved.
    const t = setTimeout(() => {
      void fetch('/api/activity/view', { method: 'POST', keepalive: true, headers: { 'x-lightning-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ path: path + (search ? `?${search}` : ''), title: document.title }) }).catch(() => undefined);
    }, 800);
    return () => clearTimeout(t);
  }, [path, search]);
  return null;
}
