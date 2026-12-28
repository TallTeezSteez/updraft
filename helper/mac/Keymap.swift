// Mac key codes -> the Windows virtual-key numbers the rest of the app already uses.
// Translating here means hotkey matching (src/main/keys.ts), saved hotkeys and their tests stay shared.
// Option is Alt and Command is Win, the same keys in the same place on the keyboard.

let macKeyToVk: [Int: Int] = [
  // Letters (Windows numbers them by their capital letter)
  0: 0x41, 11: 0x42, 8: 0x43, 2: 0x44, 14: 0x45, 3: 0x46, 5: 0x47, 4: 0x48, 34: 0x49, 38: 0x4A, 40: 0x4B, 37: 0x4C,
  46: 0x4D, 45: 0x4E, 31: 0x4F, 35: 0x50, 12: 0x51, 15: 0x52, 1: 0x53, 17: 0x54, 32: 0x55, 9: 0x56, 13: 0x57, 7: 0x58,
  16: 0x59, 6: 0x5A,
  // Number row
  29: 0x30, 18: 0x31, 19: 0x32, 20: 0x33, 21: 0x34, 23: 0x35, 22: 0x36, 26: 0x37, 28: 0x38, 25: 0x39,
  // Punctuation
  41: 0xBA, 24: 0xBB, 43: 0xBC, 27: 0xBD, 47: 0xBE, 44: 0xBF, 50: 0xC0, 33: 0xDB, 42: 0xDC, 30: 0xDD, 39: 0xDE,
  // Editing and navigation
  36: 0x0D, 48: 0x09, 49: 0x20, 51: 0x08, 53: 0x1B, 76: 0x0D, 114: 0x2D, 117: 0x2E,
  115: 0x24, 119: 0x23, 116: 0x21, 121: 0x22, 123: 0x25, 124: 0x27, 125: 0x28, 126: 0x26,
  // Modifiers: left and right stay separate
  56: 0xA0, 60: 0xA1, 59: 0xA2, 62: 0xA3, 58: 0xA4, 61: 0xA5, 55: 0x5B, 54: 0x5C, 57: 0x14,
  // F1-F20
  122: 0x70, 120: 0x71, 99: 0x72, 118: 0x73, 96: 0x74, 97: 0x75, 98: 0x76, 100: 0x77, 101: 0x78, 109: 0x79,
  103: 0x7A, 111: 0x7B, 105: 0x7C, 107: 0x7D, 113: 0x7E, 106: 0x7F, 64: 0x80, 79: 0x81, 80: 0x82, 90: 0x83,
  // Number pad
  82: 0x60, 83: 0x61, 84: 0x62, 85: 0x63, 86: 0x64, 87: 0x65, 88: 0x66, 89: 0x67, 91: 0x68, 92: 0x69,
  67: 0x6A, 69: 0x6B, 78: 0x6D, 65: 0x6E, 75: 0x6F,
]

/// Keys with no Windows number still count as "another key" (which cancels a hold), under a number nothing else uses.
func vkFor(macKey: Int) -> Int {
  macKeyToVk[macKey] ?? (0x100 + macKey)
}

/// Which bit of an event's flags says this modifier is down. Tells left from right, which the plain flags can't.
let modifierDeviceMask: [Int: UInt64] = [
  59: 0x0000_0001, // left Control
  56: 0x0000_0002, // left Shift
  60: 0x0000_0004, // right Shift
  55: 0x0000_0008, // left Command
  54: 0x0000_0010, // right Command
  58: 0x0000_0020, // left Option
  61: 0x0000_0040, // right Option
  62: 0x0000_2000, // right Control
]

let modifierNames: [(mask: UInt64, name: String)] = [
  (0x0000_0001, "LCtrl"), (0x0000_0002, "LShift"), (0x0000_0004, "RShift"), (0x0000_0008, "LWin"),
  (0x0000_0010, "RWin"), (0x0000_0020, "LAlt"), (0x0000_0040, "RAlt"), (0x0000_2000, "RCtrl"),
]
