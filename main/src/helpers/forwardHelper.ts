import { fetchFile, convertBilibiliShortUrlToBv, isBilibiliShortUrl } from '../utils/urls';
import { CustomFile } from 'telegram/client/uploads';
import { base64decode } from 'nodejs-base64';
import { getLogger } from 'log4js';
import { Entity } from 'telegram/define';
import { ForwardMessage, MessageElem } from '../client/QQClient';
import { Api } from 'telegram';
import { imageSize } from 'image-size';
import env from '../models/env';
import { md5Hex } from '../utils/hashing';
import posthog from '../models/posthog';
import fs from 'fs';
import { format } from 'date-fns';
import { fileTypeFromBuffer, fileTypeFromFile, FileTypeResult } from 'file-type';
import { GroupRole } from '../client/QQClient';
import { createCanvas, loadImage } from 'canvas';
import path from 'path';
import makeHeaderImage from './makeHeaderImage';
import fsP from 'fs/promises';

const log = getLogger('ForwardHelper');

const htmlEscape = (text: string) =>
  text.replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const readXmlAttribute = (xml: string, name: string) => {
  const match = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(xml);
  return (match?.[1] ?? match?.[2] ?? '').trim();
};

const elemToPreviewText = (elem: MessageElem): string => {
  switch (elem.type) {
    case 'text':
      return elem.text;
    case 'markdown':
      return elem.content;
    case 'at':
      return elem.text || `@${elem.qq}`;
    case 'face':
    case 'sface':
      return elem.text ? `[${elem.text}]` : '[表情]';
    case 'bface':
      return '[表情]';
    case 'image':
      return elem.asface ? '[表情]' : '[图片]';
    case 'flash':
      return '[闪照]';
    case 'record':
      return '[语音]';
    case 'video':
      return '[视频]';
    case 'file':
      return `[文件]${elem.name || ''}`;
    case 'location':
      return '[位置]';
    case 'share':
      return elem.title || '[分享]';
    case 'json': {
      try {
        const parsed = JSON.parse(elem.data);
        if (parsed?.type === 'forward' || parsed?.app === 'com.tencent.multimsg') return '[聊天记录]';
      }
      catch {
        // 忽略无法解析的卡片
      }
      return '[卡片消息]';
    }
    case 'xml':
      return /viewMultiMsg/i.test(elem.data) ? '[聊天记录]' : '[XML 卡片]';
    case 'forward':
    case 'node':
      return '[聊天记录]';
    case 'poke':
      return '[戳一戳]';
    case 'rps':
      return '[猜拳]';
    case 'dice':
      return '[骰子]';
    default:
      return '';
  }
};

// 部分协议端（如 SnowLuma）的 get_forward_msg 不返回 raw_message，
// 预览必须从结构化消息段生成。
const getForwardMessageBrief = (message: ForwardMessage) => {
  const fromElems = (message.message || [])
    .map(elemToPreviewText)
    .filter(Boolean)
    .join('');
  const brief = fromElems || (message.raw_message || '').trim() || '[消息]';
  return brief.length > 10 ? brief.substring(0, 10) + '…' : brief;
};

const isRedPacketJson = (jsonObj: any, raw: string) =>
  /qwallet|red.?bag|red.?packet|hong.?bao|红包/i.test(`${jsonObj?.app || ''} ${raw}`);

const getCardText = (value: any): string => {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = getCardText(item);
      if (text) return text;
    }
    return '';
  }
  if (typeof value !== 'object') return '';
  for (const key of ['prompt', 'title', 'text', 'content', 'desc', 'description', 'summary', 'name', 'brief']) {
    const text = getCardText(value[key]);
    if (text) return text;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (['app', 'view', 'ver', 'config', 'extra', 'sourceAd'].includes(key)) continue;
    const text = getCardText(nested);
    if (text) return text;
  }
  return '';
};

const formatRedPacketText = (text: string) => {
  text = text.trim();
  if (!text) return '[QQ红包]';
  return /红包/.test(text) ? text : `[QQ红包] ${text}`;
};

const bufferOrPathCustomFile = (filename: string, bufferOrPath: Buffer | string) => {
  if (!bufferOrPath) throw new Error('[bufferOrPathCustomFile] bufferOrPath is empty');
  const isBuffer = Buffer.isBuffer(bufferOrPath);
  let size: number;
  if (isBuffer) {
    size = bufferOrPath.length;
  }
  else {
    size = fs.statSync(bufferOrPath).size;
  }
  return new CustomFile(filename, size, isBuffer ? '' : bufferOrPath, isBuffer ? bufferOrPath : undefined);
};

const headImageBlockMap = new Map<string, Promise<void>>();

export default {
  async downloadToCustomFile(url: string, allowWebp = false, filename?: string) {
    // url 可以是一个本地路径
    const file = /^https?:\/\//.test(url) ? await fetchFile(url) : url;
    const isBuffer = Buffer.isBuffer(file);
    if (filename) {
      return bufferOrPathCustomFile(filename, file);
    }
    const type = await (isBuffer ? fileTypeFromBuffer : fileTypeFromFile)(file as any);
    // The photo must be at most 10 MB in size. The photo's width and height must not exceed 10000 in total. Width and height ratio must be at most 20
    if (type.ext === 'png' || type.ext === 'jpg') {
      const dimensions = imageSize(file);
      const aspectRatio = dimensions.width / dimensions.height;
      if (aspectRatio > 20 || aspectRatio < 1 / 20
        || dimensions.width + dimensions.height > 10000
      ) {
        // 让 Telegram 服务器下载
        return url;
      }
    }
    if (allowWebp) {
      return bufferOrPathCustomFile(`image.${type.ext}`, file);
    }
    else {
      // 防止 webp 作为贴纸发送时丢失发送者信息
      return bufferOrPathCustomFile(`image.${type.ext === 'webp' ? 'png' : type.ext}`, file);
    }
  },

  hSize(size: number) {
    const BYTE = 1024;

    if (size < BYTE)
      return size + 'B';
    if (size < Math.pow(BYTE, 2))
      return (size / BYTE).toFixed(1) + 'KB';
    if (size < Math.pow(BYTE, 3))
      return (size / Math.pow(BYTE, 2)).toFixed(1) + 'MB';
    if (size < Math.pow(BYTE, 4))
      return (size / Math.pow(BYTE, 3)).toFixed(1) + 'GB';
    return (size / Math.pow(BYTE, 4)).toFixed(1) + 'TB';
  },

  htmlEscape,

  async processJson(json: string) {
    const jsonObj = JSON.parse(json);
    if (isRedPacketJson(jsonObj, json)) {
      return { type: 'text', text: formatRedPacketText(getCardText(jsonObj)) };
    }
    if (jsonObj.app === 'com.tencent.mannounce') {
      try {
        const title = base64decode(jsonObj.meta.mannounce.title);
        const content = base64decode(jsonObj.meta.mannounce.text);
        return { type: 'text', text: title + '\n\n' + content };
      }
      catch (err) {
        log.error('解析群公告时出错', err);
        posthog.capture('解析群公告时出错', { error: err });
        return { type: 'text', text: '[群公告]' };
      }
    }
    else if (jsonObj.app === 'com.tencent.multimsg') {
      try {
        const resId = jsonObj.meta?.detail?.resid;
        const fileName = jsonObj.meta?.detail?.uniseq;
        if (resId) {
          return { type: 'forward', resId, fileName };
        }
        else {
          return { type: 'text', text: '[解析转发消息时出错：没有 resId]' };
        }
      }
      catch (err) {
        posthog.capture('解析转发消息时出错', { error: err });
      }
    }
    else if (jsonObj.app === 'com.tencent.map') {
      try {
        const location = jsonObj.meta?.['Location.Search'];
        return {
          type: 'location',
          address: location.address,
          lat: location.lat,
          lng: location.lng,
        };
      }
      catch (err) {
        posthog.capture('解析定位时出错', { error: err });
      }
    }
    else if (jsonObj.app === 'com.tencent.tuwen.lua') {
      try {
        const news = jsonObj.meta?.news;
        const title = jsonObj.prompt?.trim() || news?.title || news?.desc;
        const jumpUrl = news?.jumpUrl || jsonObj.meta?.detail?.jumpUrl;
        if (jumpUrl) {
          return {
            type: 'text',
            text: title ? `${title}\n${jumpUrl}` : jumpUrl,
          };
        }
        if (title) {
          return {
            type: 'text',
            text: title,
          };
        }
      }
      catch (err) {
        log.error('解析图文分享时出错', err);
        posthog.capture('解析图文分享时出错', { error: err });
      }
    }
    else if (jsonObj.app === 'com.tencent.miniapp_01') {
      try {
        const detail = jsonObj.meta?.detail_1 || jsonObj.meta?.detail;
        const title = jsonObj.prompt?.trim() || detail?.title || detail?.desc;
        let jumpUrl = detail?.qqdocurl || detail?.url;
        if (jumpUrl && !/^https?:\/\//.test(jumpUrl)) {
          jumpUrl = 'https://' + jumpUrl;
        }
        // 如果是 Bilibili 短链接（b23.tv / bili2233.cn），转换为 BV 链接
        if (jumpUrl && isBilibiliShortUrl(jumpUrl)) {
          jumpUrl = await convertBilibiliShortUrlToBv(jumpUrl);
        }
        if (jumpUrl) {
          return {
            type: 'text',
            text: title ? `${title}\n${jumpUrl}` : jumpUrl,
          };
        }
        if (title) {
          return {
            type: 'text',
            text: title,
          };
        }
      }
      catch (err) {
        log.error('解析小程序分享时出错', err);
        posthog.capture('解析小程序分享时出错', { error: err });
      }
    }
    let appurl: string;
    const biliRegex = /(https?:\\?\/\\?\/(?:b23\.tv|bili2233\.cn)\\?\/\w*)\??/;
    const zhihuRegex = /(https?:\\?\/\\?\/\w*\.?zhihu\.com\\?\/[^?"=]*)\??/;
    const biliRegex2 = /(https?:\\?\/\\?\/\w*\.?bilibili\.com\\?\/[^?"=]*)\??/;
    const jsonLinkRegex = /{.*"app":"com.tencent.structmsg".*"jumpUrl":"(https?:\\?\/\\?\/[^",]*)".*}/;
    const jsonAppLinkRegex = /"contentJumpUrl": ?"(https?:\\?\/\\?\/[^",]*)"/;
    if (biliRegex.test(json))
      appurl = json.match(biliRegex)[1].replace(/\\\//g, '/');
    else if (biliRegex2.test(json))
      appurl = json.match(biliRegex2)[1].replace(/\\\//g, '/');
    else if (zhihuRegex.test(json))
      appurl = json.match(zhihuRegex)[1].replace(/\\\//g, '/');
    else if (jsonLinkRegex.test(json))
      appurl = json.match(jsonLinkRegex)[1].replace(/\\\//g, '/');
    else if (jsonAppLinkRegex.test(json))
      appurl = json.match(jsonAppLinkRegex)[1].replace(/\\\//g, '/');
    if (appurl) {
      // Bilibili 短链接（b23.tv / bili2233.cn）转换为 BV 链接
      if (isBilibiliShortUrl(appurl)) {
        appurl = await convertBilibiliShortUrlToBv(appurl);
      }
      return { type: 'text', text: appurl };
    }
    else {
      // TODO 记录无法解析的 JSON
      return { type: 'text', text: `[JSON] ${jsonObj?.app}` };
    }
  },

  processXml(xml: string):
    { type: 'forward', resId: string, fileName?: string } | { type: 'text', text: string } | { type: 'image', md5: string } {
    const urlRegex = /url="([^"]+)"/;
    const md5ImageRegex = /image md5="([A-F\d]{32})"/;
    let text: string;
    if (urlRegex.test(xml))
      text = xml.match(urlRegex)[1].replace(/\\\//g, '/');
    if (xml.includes('action="viewMultiMsg"') || readXmlAttribute(xml, 'action') === 'viewMultiMsg') {
      const resId = readXmlAttribute(xml, 'm_resid');
      const fileName = readXmlAttribute(xml, 'm_fileName');
      // 部分协议端（如 SnowLuma）的嵌套转发 m_resid 为空，只带 m_fileName。
      // 把 fileName 作为候选返回，由调用方依次尝试获取。
      if (resId) {
        return {
          type: 'forward',
          resId,
          fileName: fileName || undefined,
        };
      }
      if (fileName) {
        return {
          type: 'forward',
          resId: fileName,
          fileName,
        };
      }
      text = '[聊天记录]';
    }
    else if (text) {
      text = text.replace(/&amp;/g, '&');
      return {
        type: 'text',
        text,
      };
    }
    else if (md5ImageRegex.test(xml)) {
      const imgMd5 = xml.match(md5ImageRegex)![1];
      return {
        type: 'image',
        md5: imgMd5,
      };
    }
    else {
      return {
        type: 'text',
        text: '[XML]',
      };
    }
    return {
      type: 'text',
      text: text || '[聊天记录]',
    };
  },

  getUserDisplayName(user: Entity) {
    let res: string;
    if (!user) {
      res = '未知';
    }
    else if ('firstName' in user) {
      res = user.firstName +
        (user.lastName ? ' ' + user.lastName : '');
    }
    else if ('title' in user) {
      res = user.title;
    }
    else if ('id' in user) {
      res = user.id.toString();
    }
    else {
      res = '未知';
    }
    return res;
  },

  generateForwardBrief(messages: ForwardMessage[]) {
    const count = messages.length;
    // 取前四条
    messages = messages.slice(0, 4);
    let result = '<b>转发的消息记录</b>';
    for (const message of messages) {
      result += `\n<b>${htmlEscape(message.nickname || '未知')}: </b>` +
        `${htmlEscape(getForwardMessageBrief(message))}`;
    }
    if (count > messages.length) {
      result += `\n<b>共 ${count} 条消息记录</b>`;
    }
    return result;
  },

  getMessageDocumentId(message: Api.Message) {
    if (message.document) {
      return BigInt(message.document.id.toString());
    }
    if (message.file) {
      const media = Reflect.get(message.file, 'media');
      return BigInt(media.id.toString());
    }
    return null;
  },

  generateRichHeaderUrl(apiKey: string, userId: number, messageHeader = '') {
    const url = new URL(`${env.WEB_ENDPOINT}/richHeader/${apiKey}/${userId}`);
    // 防止群名片刷新慢
    messageHeader && url.searchParams.set('hash', md5Hex(messageHeader).substring(0, 10));
    url.searchParams.set('date', format(new Date(), 'yyyy-MM-dd'));
    return url.toString();
  },

  generateTelegramAvatarUrl(instanceId: number, userId: number) {
    if (!env.WEB_ENDPOINT) return '';
    const url = new URL(`${env.WEB_ENDPOINT}/telegramAvatar/${instanceId}/${userId}`);
    return url.toString();
  },

  peerToId(peer: Api.TypePeer) {
    if (peer instanceof Api.PeerUser) {
      return peer.userId.toJSNumber();
    }
    if (peer instanceof Api.PeerChat) {
      return peer.chatId.toJSNumber();
    }
    if (peer instanceof Api.PeerChannel) {
      return peer.channelId.toJSNumber();
    }
    return undefined;
  },

  headImageForQQ(nameColor: string, avatarHash: string, avatarPath: () => Promise<string>, name: string, title: string, role: GroupRole) {
    const hashKey = md5Hex(nameColor + avatarHash + name + title + role);
    const cachedPath = path.join(env.CACHE_DIR, hashKey + '.png');
    if (fs.existsSync(cachedPath)) {
      return cachedPath;
    }
    if (headImageBlockMap.has(hashKey)) {
      return null;
    }

    headImageBlockMap.set(hashKey, (async () => {
      try {
        const avatar = await avatarPath();
        const img = await makeHeaderImage(nameColor, avatar, name, title, role);
        await fsP.writeFile(cachedPath, img);
        headImageBlockMap.delete(hashKey);
      }
      catch (e) {
        log.error('生成头像时出错', e);
        posthog.capture('生成头像时出错', { error: e });
        headImageBlockMap.delete(hashKey);
      }
    })());
    return null;
  },

  getStickerBrief(sticker: Api.Document) {
    const emojis = sticker.attributes.find((attr) => attr instanceof Api.DocumentAttributeSticker)?.alt || '';
    if (!emojis) return '[贴纸]';
    return `[贴纸 ${emojis}]`;
  },

  async fileTypeFromCustomFile(file: CustomFile | string) {
    let fileType: FileTypeResult;
    if (typeof file === 'object') {
      if (file.buffer) {
        fileType = await fileTypeFromBuffer(file.buffer);
      }
      else {
        fileType = await fileTypeFromFile(file.path);
      }
    }
    else {
      fileType = await fileTypeFromFile(file);
    }
    return fileType;
  },
};
