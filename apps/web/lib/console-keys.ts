// ESXi's console turns a key symbol into the key of a US keyboard and leaves Shift as it is: "A" without Shift arrives as
// "a", "@" typed with AltGr (a Turkish keyboard) as "2". So the Shift the symbol needs on a US keyboard is sent with it,
// whatever the person's own keyboard used, and Caps Lock stays on this side (the symbol says the case already).
type Send = (keysym: number, code: string | null, down?: boolean) => void;
const SHIFTS = [0xffe1, 0xffe2];
const ALTGR = [0xfe03, 0xffea, 0xff7e]; // ISO_Level3_Shift, Alt_R, Mode_switch
const CAPS = 0xffe5;
const shifted = new Set([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ~!@#$%^&*()_+{}|:"<>?'].map((c) => c.charCodeAt(0)));

export class ConsoleKeys {
  private held = new Map<number, string | null>(); // Shift and AltGr keys down on the person's keyboard
  private tapped = new Set<number>(); // keys sent down and up at once: their own "up" says nothing
  private send: Send;
  constructor(send: Send) { this.send = send; }

  // A key event of the person's keyboard (noVNC's sendKey: no `down` means a press and release).
  key(keysym: number, code: string | null, down?: boolean) {
    if (keysym === CAPS) return;
    if (SHIFTS.includes(keysym) || ALTGR.includes(keysym)) {
      if (down) this.held.set(keysym, code); else this.held.delete(keysym);
      this.send(keysym, code, down);
      return;
    }
    if (down === false) { if (!this.tapped.delete(keysym)) this.send(keysym, code, false); return; }
    if (keysym < 0x20 || keysym > 0x7e) { this.send(keysym, code, down); return; }
    const shift = [...this.held].filter(([k]) => SHIFTS.includes(k)), alt = [...this.held].filter(([k]) => ALTGR.includes(k));
    const need = shifted.has(keysym);
    // Space is the same with and without Shift; with the right modifiers the key goes as it came.
    if (!alt.length && (keysym === 0x20 || need === shift.length > 0)) { this.send(keysym, code, down); return; }
    const release = [...alt, ...(need ? [] : shift)];
    for (const [k, c] of release) this.send(k, c, false);
    const press = need && !shift.length;
    if (press) this.send(SHIFTS[0], 'ShiftLeft', true);
    this.send(keysym, null, true);
    this.send(keysym, null, false);
    if (press) this.send(SHIFTS[0], 'ShiftLeft', false);
    for (const [k, c] of release) this.send(k, c, true);
    if (down) this.tapped.add(keysym);
  }

  // The keyboard's focus is gone: keys released elsewhere are not heard of.
  reset() { this.held.clear(); this.tapped.clear(); }
}
