// KeyboardEvent.code (physical key, layout independent) -> nut-js Key name.

const DIRECT = [
  'Escape', 'Backspace', 'Tab', 'Space', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'Delete',
  'CapsLock', 'ScrollLock', 'Pause', 'NumLock', 'Minus', 'Equal', 'Backslash', 'Semicolon', 'Quote',
  'Comma', 'Period', 'Slash', 'Enter',
];

const SPECIAL = {
  Backquote: 'Grave',
  BracketLeft: 'LeftBracket',
  BracketRight: 'RightBracket',
  IntlBackslash: 'Backslash',
  ShiftLeft: 'LeftShift',
  ShiftRight: 'RightShift',
  ControlLeft: 'LeftControl',
  ControlRight: 'RightControl',
  AltLeft: 'LeftAlt',
  AltRight: 'RightAlt',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  NumpadAdd: 'Add',
  NumpadSubtract: 'Subtract',
  NumpadMultiply: 'Multiply',
  NumpadDivide: 'Divide',
  NumpadDecimal: 'Decimal',
  NumpadEnter: 'Enter',
  NumpadEqual: 'NumPadEqual',
  PrintScreen: 'Print',
  ContextMenu: 'Menu',
  AudioVolumeMute: 'AudioMute',
  AudioVolumeDown: 'AudioVolDown',
  AudioVolumeUp: 'AudioVolUp',
  MediaPlayPause: 'AudioPlay',
  MediaStop: 'AudioStop',
  MediaTrackNext: 'AudioNext',
  MediaTrackPrevious: 'AudioPrev',
};

export function nutKeyName(code, platform = process.platform) {
  if (typeof code !== 'string' || code.length > 32) return null;
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return m[1];
  if ((m = /^Digit([0-9])$/.exec(code))) return `Num${m[1]}`;
  if ((m = /^Numpad([0-9])$/.exec(code))) return `NumPad${m[1]}`;
  if ((m = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code))) return code;
  if (DIRECT.includes(code)) return code;
  if (code === 'MetaLeft' || code === 'OSLeft') return platform === 'darwin' ? 'LeftCmd' : 'LeftSuper';
  if (code === 'MetaRight' || code === 'OSRight') return platform === 'darwin' ? 'RightCmd' : 'RightSuper';
  return SPECIAL[code] ?? null;
}
