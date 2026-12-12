// QQ 入站信封解析：群消息是 [Chat history begins]…[Current message]\n[昵称 (openid)] 正文 (@you)
// 真实入站还可能在正文前带 buildDynamicCtx 媒体行（- Image: ...）和 [Quoted message begins] 引用块。
export const CURRENT_MARK = '[Current message]';

const HISTORY_PREFIX_RE = /^\[Chat history begins\][\s\S]*?\[Chat history ends\]\s*(?:\[Current message\]\s*)?/;
const QUOTED_BLOCK_RE = /\[Quoted message begins\][\s\S]*?\[Quoted message ends\]\s*(?:\[Current message\]\s*)?/;
const DYNAMIC_MEDIA_LINE = /^[-*•]\s*(Image|Video|File|ASR|Voice):\s*(.+?)\s*$/i;
const REF_ATTACH_HEAD = /^\[Reference attachments\]\s*$/i;
const REF_ATTACH_ITEM = /^\s{2,}-\s+(?:Image|Video|File|Voice):\s*.+$/i;

function consumeDynamicPrefix(text) {
  const lines = String(text ?? '').split('\n');
  const media = [];
  let inRef = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (REF_ATTACH_HEAD.test(line.trim())) {
      inRef = true;
      i += 1;
      continue;
    }
    if (inRef && REF_ATTACH_ITEM.test(line)) {
      i += 1;
      continue;
    }
    inRef = false;
    const m = DYNAMIC_MEDIA_LINE.exec(line.trim());
    if (m) {
      media.push(`- ${m[1]}: ${m[2].trim()}`);
      i += 1;
      continue;
    }
    break;
  }
  return { media, rest: lines.slice(i).join('\n') };
}

/** 去掉 @提及 标记、末尾的 (@you)，压缩空白。 */
export function cleanBody(text) {
  return String(text ?? '')
    .replace(/<@[0-9A-Fa-f]+>/g, '')
    .replace(/\(@you\)/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * 从入站文本里取出“当前这条消息”、媒体行、发送者与是否被 @（mentioned）。
 * - 有 [Current message]：剥掉群历史与引用块，并提取前置媒体行后再解析 [昵称 (openid)]
 * - 没有：若仅为 [Chat history begins] 块则原样留给外层噪声过滤；否则先剥前置媒体行再解析发送者
 */
export function normalizeInbound(text) {
  const raw = String(text ?? '');
  const trimmed = raw.trimStart();
  const hasCurrent = raw.includes(CURRENT_MARK);
  if (!hasCurrent && trimmed.startsWith('[Chat history begins]')) {
    return {
      current: cleanBody(raw),
      sender: null,
      hadEnvelope: false,
      mentioned: /\(@you\)/.test(raw),
      media: [],
    };
  }

  let preMedia = [];
  let tail;
  if (hasCurrent) {
    const work = raw.replace(HISTORY_PREFIX_RE, '');
    const qm = QUOTED_BLOCK_RE.exec(work);
    if (qm) {
      const beforeQuote = work.slice(0, qm.index).replace(/^\s*\[Current message\]\s*/, '');
      preMedia = consumeDynamicPrefix(beforeQuote).media;
      const afterQuote = work.slice(qm.index + qm[0].length);
      tail = afterQuote.includes(CURRENT_MARK)
        ? afterQuote.slice(afterQuote.lastIndexOf(CURRENT_MARK) + CURRENT_MARK.length)
        : afterQuote;
    } else {
      const idx = work.lastIndexOf(CURRENT_MARK);
      tail = idx >= 0 ? work.slice(idx + CURRENT_MARK.length) : work;
    }
  } else {
    tail = raw;
  }

  const tailParsed = consumeDynamicPrefix(tail);
  const media = [...preMedia, ...tailParsed.media];
  const senderMatch = /^\s*\[([^\]]*?)\s*\(([^)]+)\)\]/.exec(tailParsed.rest);
  const sender = senderMatch ? { name: senderMatch[1], id: senderMatch[2] } : null;
  const withoutSender = senderMatch ? tailParsed.rest.slice(senderMatch[0].length) : tailParsed.rest;
  const mentioned = /\(@you\)/.test(withoutSender);
  const cleaned = cleanBody(withoutSender);
  const current = media.length ? (cleaned ? `${media.join('\n')}\n${cleaned}` : media.join('\n')) : cleaned;
  return {
    current,
    sender,
    hadEnvelope: hasCurrent,
    mentioned,
    media,
  };
}

/** 宿主/系统注入的杂项文本，不该当用户消息。 */
export function isSystemNoise(text) {
  const t = String(text ?? '').trimStart();
  return (
    t.startsWith('[Chat history begins]') ||
    t.startsWith('The working directory changed') ||
    t.startsWith('[model changed') ||
    t.startsWith('Time sampled while preparing')
  );
}
