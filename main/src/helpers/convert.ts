import { withMediaTimeout } from './mediaTimeout';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import { file as createTempFile } from 'tmp-promise';
import fsP from 'fs/promises';
import convertWithFfmpeg from '../encoding/convertWithFfmpeg';
import tgsToGif from '../encoding/tgsToGif';
import env from '../models/env';
import { fileTypeFromBuffer, fileTypeFromFile } from 'file-type';

const CACHE_PATH = env.CACHE_DIR;
fs.mkdirSync(CACHE_PATH, { recursive: true });

// 首先查找缓存，要是缓存中没有的话执行第二个参数的方法转换到缓存的文件
const cachedConvert = async (key: string, convert: (outputPath: string) => Promise<any>) => {
  const convertedPath = path.join(CACHE_PATH, key);
  if (!fs.existsSync(convertedPath)) {
    await convert(convertedPath);
  }
  return convertedPath;
};

// 转换尚未完成或已超时的文件不能作为缓存命中。
const convertGif = async (target: string, run: (output: string) => Promise<unknown>) => {
  const temp = await createTempFile({ tmpdir: CACHE_PATH, postfix: '.gif' });
  try {
    await withMediaTimeout('GIF 转换超时（120 秒）', () => run(temp.path));
    if (!(await fsP.stat(temp.path)).size) throw new Error('GIF 转换结果为空');
    await fsP.rename(temp.path, target);
  }
  finally {
    await temp.cleanup();
  }
};

const convert = {
  cached: cachedConvert,
  cachedBuffer: (key: string, buf: () => Promise<Buffer | Uint8Array | string>) =>
    cachedConvert(key, async (convertedPath) => {
      await fsP.writeFile(convertedPath, await buf());
    }),
  // webp2png，这里 webpData 是方法因为不需要的话就不获取了
  png: (key: string, webpData: () => Promise<Buffer | Uint8Array | string>) =>
    cachedConvert(key + '.png', async (convertedPath) => {
      await sharp(await webpData()).png().toFile(convertedPath);
    }),
  video2gif: (key: string, webmData: () => Promise<Buffer | Uint8Array | string>, webm = false) =>
    cachedConvert(key + '.gif', async (convertedPath) => {
      const data = await webmData();
      const temp = await createTempFile();
      try {
        await fsP.writeFile(temp.path, data);
        await convertGif(convertedPath, output =>
          convertWithFfmpeg(temp.path, output, 'gif', webm ? 'libvpx-vp9' : undefined));
      }
      finally {
        await temp.cleanup();
      }
    }),
  tgs2gif: (key: string, tgsData: () => Promise<Buffer | Uint8Array | string>) =>
    cachedConvert(key + '.gif', async (convertedPath) => {
      const data = await tgsData();
      await convertGif(convertedPath, async output => {
        const input = output.slice(0, -4);
        try {
          await fsP.writeFile(input, data);
          await tgsToGif(input);
        }
        finally {
          await fsP.rm(input, { force: true });
        }
      });
    }),
  webp: (key: string, imageData: () => Promise<Buffer | Uint8Array | string>) =>
    cachedConvert(key + '.webp', async (convertedPath) => {
      await sharp(await imageData()).webp().toFile(convertedPath);
    }),
  webm: (key: string, filePath: string) =>
    cachedConvert(key + '.webm', async (convertedPath) => {
      await convertWithFfmpeg(filePath, convertedPath, 'webm');
    }),
  webpOrWebm: async (key: string, imageData: () => Promise<Buffer | Uint8Array>) => {
    const filePath = await convert.cachedBuffer(key, imageData);
    const fileType = await fileTypeFromFile(filePath);
    if (fileType.mime === 'image/gif') {
      return await convert.webm(key, filePath);
    }
    else {
      return await convert.webp(key, async () => filePath);
    }
  },
  customEmoji: async (key: string, imageData: () => Promise<Buffer | Uint8Array | string>, useSmallSize: boolean) => {
    if (useSmallSize) {
      const pathPng = path.join(CACHE_PATH, key + '@50.png');
      const pathGif = path.join(CACHE_PATH, key + '@50.gif');
      if (fs.existsSync(pathPng)) return pathPng;
      if (fs.existsSync(pathGif)) return pathGif;
    }
    else {
      const pathPng = path.join(CACHE_PATH, key + '.png');
      const pathGif = path.join(CACHE_PATH, key + '.gif');
      if (fs.existsSync(pathPng)) return pathPng;
      if (fs.existsSync(pathGif)) return pathGif;
    }
    // file not found
    const data = await imageData() as Buffer;
    const fileType = (await fileTypeFromBuffer(data))?.mime || 'image/';
    let pathPngOrig: string, pathGifOrig: string;
    if (fileType.startsWith('image/')) {
      pathPngOrig = await convert.png(key, () => Promise.resolve(data));
    }
    else {
      pathGifOrig = await convert.tgs2gif(key, () => Promise.resolve(data));
    }
    if (!useSmallSize) return pathPngOrig || pathGifOrig;
    if (pathPngOrig) {
      return await cachedConvert(key + '@50.png', async (convertedPath) => {
        await sharp(pathPngOrig).resize(50).toFile(convertedPath);
      });
    }
    else {
      return await cachedConvert(key + '@50.gif', async (convertedPath) => {
        await sharp(pathGifOrig).resize(50).toFile(convertedPath);
      });
    }
  },
};

export default convert;
