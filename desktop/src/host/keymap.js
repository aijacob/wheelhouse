// KeyboardEvent.code (physical key, layout independent) -> libnut key name.
// Names follow libnut's key table (the same one nut-js uses).

const SAME = {
  Escape: 'escape', Backspace: 'backspace', Tab: 'tab', Space: 'space', Enter: 'enter',
  Insert: 'insert', Delete: 'delete', Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown',
  CapsLock: 'caps_lock', ScrollLock: 'scroll_lock', NumLock: 'num_lock',
  Minus: '-', Equal: '=', Backslash: '\\', IntlBackslash: '\\', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/', Backquote: '`', BracketLeft: '[', BracketRight: ']',
  ShiftLeft: 'shift', ShiftRight: 'right_shift',
  ControlLeft: 'control', ControlRight: 'right_control',
  AltLeft: 'alt', AltRight: 'right_alt',
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  NumpadAdd: 'add', NumpadSubtract: 'subtract', NumpadMultiply: 'multiply', NumpadDivide: 'divide',
  NumpadDecimal: 'numpad_decimal', NumpadEnter: 'enter', NumpadEqual: 'numpad_equal',
  PrintScreen: 'printscreen', ContextMenu: 'menu',
  AudioVolumeMute: 'audio_mute', AudioVolumeDown: 'audio_vol_down', AudioVolumeUp: 'audio_vol_up',
  MediaPlayPause: 'audio_play', MediaStop: 'audio_stop', MediaTrackNext: 'audio_next', MediaTrackPrevious: 'audio_prev',
};

const SUPER = { darwin: ['cmd', 'right_cmd'], win32: ['win', 'right_win'] };

export function libnutKey(code, platform = process.platform) {
  if (typeof code !== 'string' || code.length > 32) return null;
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return m[1].toLowerCase();
  if ((m = /^Digit([0-9])$/.exec(code))) return m[1];
  if ((m = /^Numpad([0-9])$/.exec(code))) return `numpad_${m[1]}`;
  if ((m = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code))) return `f${m[1]}`;
  if (code === 'MetaLeft' || code === 'OSLeft') return (SUPER[platform] || ['meta'])[0];
  if (code === 'MetaRight' || code === 'OSRight') return (SUPER[platform] || ['meta', 'right_meta'])[1];
  return Object.hasOwn(SAME, code) ? SAME[code] : null;
}
