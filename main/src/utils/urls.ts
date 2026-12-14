import axios from 'axios';
import { Friend, Group } from '../client/QQClient';
import * as https from 'node:https';

/**
 * 生成 QQ 用户头像 URL
 * @param uin QQ 号
 * @param size 头像尺寸，默认 0
 */
export function getQQUserAvatarUrl(uin: number | string, size = 0): string {
  return `https://q1.qlogo.cn/g?b=qq&nk=${uin}&s=${size}`;
}

/**
 * 获取经过验证的 QQ 用户头像 URL。
 * 仅当使用默认 size（s=0）时，通过 HEAD 请求检查 Last-Modified 头；
 * 若异常（年份 ≤ 1990）则 fallback 到 s=100。
 * 若调用者传入了非默认的 size，则不做检查直接返回。
 */
export async function getValidQQUserAvatarUrl(uin: number | string, size = 0): Promise<string> {
  // 传入了非默认 size，直接保留不做检查
  if (size !== 0) {
    return getQQUserAvatarUrl(uin, size);
  }

  const url = getQQUserAvatarUrl(uin, 0);

  try {
    const res = await axios.head(url, { httpsAgent });
    const lastModified = res.headers['last-modified'];

    if (lastModified) {
      const d = new Date(lastModified);
      // Last-Modified: Mon, 01 Jan 1990 00:00:00 GMT 表示头像不存在
      if (d.getFullYear() <= 1990) {
        return getQQUserAvatarUrl(uin, 100);
      }
    }
  } catch {
    // HEAD 请求失败，fallback 到 s=100
    return getQQUserAvatarUrl(uin, 100);
  }

  return url;
}

export function getAvatarUrl(room: number | bigint | Friend | Group): string {
  if (!room) return '';
  if (typeof room === 'object' && 'uin' in room) {
    room = room.uin;
  }
  if (typeof room === 'object' && 'gid' in room) {
    room = -room.gid;
  }
  return room < 0 ?
    `https://p.qlogo.cn/gh/${-room}/${-room}/0` :
    getQQUserAvatarUrl(Number(room));
}

export function getImageUrlByMd5(md5: string) {
  return 'https://gchat.qpic.cn/gchatpic_new/0/0-0-' + md5.toUpperCase() + '/0';
}

export function getBigFaceUrl(file: string) {
  return `https://gxh.vip.qq.com/club/item/parcel/item/${file.substring(0, 2)}/${file.substring(0, 32)}/300x300.png`;
}

const httpsAgent = new https.Agent({
  rejectUnauthorized: false,
});

export async function fetchFile(url: string): Promise<Buffer> {
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    httpsAgent,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
    },
  });
  return res.data;
}

function resolveUin(room: number | Friend | Group): number {
  if (typeof room === 'object' && 'uin' in room) {
    return Number(room.uin);
  }
  if (typeof room === 'object' && 'gid' in room) {
    return -room.gid;
  }
  return Number(room);
}

export async function getAvatar(room: number | Friend | Group) {
  const uin = resolveUin(room);
  if (uin > 0) {
    // 用户头像：使用验证后的 URL
    const url = await getValidQQUserAvatarUrl(uin);
    return fetchFile(url);
  }
  return fetchFile(getAvatarUrl(room));
}

export function isContainsUrl(msg: string): boolean {
  return msg.includes('https://') || msg.includes('http://');
}

/** Bilibili 短链接域名：旧版 b23.tv 与新版 bili2233.cn */
const BILIBILI_SHORT_HOSTS = ['b23.tv', 'bili2233.cn'];

/** 判断是否为 Bilibili 短链接（b23.tv / bili2233.cn） */
export function isBilibiliShortUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return BILIBILI_SHORT_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

/**
 * 将 Bilibili 短链接（b23.tv / bili2233.cn）转换为 bilibili BV 链接
 * @param url Bilibili 短链接
 * @returns bilibili.com/video/BV... 链接，如果转换失败则返回原链接
 */
export async function convertBilibiliShortUrlToBv(url: string): Promise<string> {
  let currentUrl = url;
  // 短链接可能经过多次跳转（如 bili2233.cn -> b23.tv -> bilibili.com）
  for (let hop = 0; hop < 3; hop++) {
    let nextUrl: string;
    try {
      const res = await axios.head(currentUrl, {
        maxRedirects: 0,
        validateStatus: (status) => status >= 300 && status < 400,
        httpsAgent,
      });
      const location = res.headers.location;
      if (!location) break;
      nextUrl = new URL(location, currentUrl).toString();
    } catch {
      break;
    }
    // 提取 BV 链接部分，只保留 https://www.bilibili.com/video/BVxxx
    const match = nextUrl.match(/bilibili\.com\/video\/([A-Za-z0-9]+)/);
    if (match) {
      return `https://www.bilibili.com/video/${match[1]}`;
    }
    // 跳转后仍是短链接时继续跟随
    if (!isBilibiliShortUrl(nextUrl)) break;
    currentUrl = nextUrl;
  }
  return url;
}

/** @deprecated 请使用 convertBilibiliShortUrlToBv（同时支持 b23.tv 与 bili2233.cn） */
export const convertB23ToBv = convertBilibiliShortUrlToBv;
