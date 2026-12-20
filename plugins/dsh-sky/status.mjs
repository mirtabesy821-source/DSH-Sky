// A single vocabulary for the host and its native worker. Only statuses
// that describe an open microphone can display live input levels.
export const labels = {
  choosing: ["请切到目标窗口", "Switch to window"],
  sharing: ["窗口共享中", "Sharing"],
  seeing: ["共享中 · 正在听", "Sharing + Mic"],
  realtime: ["窗口共享 · 正在听", "Sharing window + Mic"],
  unified: ["正在听", "Listening"],
  unifiedChoosing: ["请选择窗口 · 收音中", "Choose window + Mic"],
  unifiedSharing: ["窗口共享 · 正在听", "Sharing window + Mic"],
  controlling: ["电脑操作 · 正在听", "Control + Mic"],
  operating: ["电脑操作中", "Computer control"],
  duplex: ["边听边读", "Listening + TTS"],
  sharingDuplex: ["共享 · 边听边读", "Share + Mic + TTS"],
  listening: ["正在听", "Listening"],
  transcribing: ["正在转写", "Transcribing"],
  sending: ["正在发送", "Sending"],
  working: ["正在执行", "Working"],
  speaking: ["正在朗读", "Speaking"],
};

export const captureStates = new Set([
  "listening",
  "seeing",
  "duplex",
  "sharingDuplex",
  "realtime",
  "controlling",
  "unified",
  "unifiedChoosing",
  "unifiedSharing",
]);
