'use strict';
const pug = require('pug');
const Cookies = require('cookies');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ log: [ 'query' ] });
const sanitizeHtml = require('sanitize-html');
const util = require('./handler-util');
const { currentThemeKey } = require('../config');

const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const relativeTime = require('dayjs/plugin/relativeTime');
require('dayjs/locale/ja');
dayjs.locale('ja');
dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(relativeTime);
dayjs.tz.setDefault('Asia/Tokyo');
const crypto = require('node:crypto');

const oneTimeTokenMap = new Map(); // キーをユーザ名、値をトークンとする連想配列

async function handle(req, res) {
  const cookies = new Cookies(req, res);
  const currentTheme = cookies.get(currentThemeKey) || 'light';
  const options = { maxAge: 30 * 86400 * 1000 };
  cookies.set(currentThemeKey, currentTheme, options);
  switch (req.method) {
    case 'GET':
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8'
      });
      const posts = await prisma.post.findMany({
        include: {
          likes: true,
          replies: {
            where: {
              parentReplyId: null
            },
            include: {
              childReplies: {
                orderBy: {
                  createdAt: 'asc'
                }
              }
            },
            orderBy: {
              createdAt: 'asc'
            }
          }
        },
        orderBy: {
          id: 'asc'
        }
      });
      posts.forEach((post) => {
        post.relativeCreatedAt = dayjs(post.createdAt).tz().fromNow();
        post.absoluteCreatedAt = dayjs(post.createdAt).tz().format('YYYY年MM月DD日 HH時mm分ss秒');

        // メッセージのHTMLをサニタイズ
        post.safeContent = sanitizeHtml(post.content, {
          allowedTags: [
            'b', 'strong',
            'i', 'em',
            'u', 'br'
          ],
          allowedAttributes: {}
        });
      });
      const oneTimeToken = crypto.randomBytes(8).toString('hex');
      oneTimeTokenMap.set(req.user, oneTimeToken);
      res.end(pug.renderFile('./views/posts.pug', {
        currentTheme,
        posts,
        user: req.user,
        oneTimeToken,
        dayjs
      }));
      console.info(
        `閲覧されました: user: ${req.user}, ` +
        `remoteAddress: ${req.socket.remoteAddress}, ` +
        `userAgent: ${req.headers['user-agent']} `
      );
      break;
    case 'POST':
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      }).on('end', async () => {
        const params = new URLSearchParams(body);
        const content = params.get('content');
        const requestedOneTimeToken = params.get('oneTimeToken');
        if (!content) {
          handleRedirectPosts(req, res);
          return;
        }
        if (!requestedOneTimeToken) {
          util.handleBadRequest(req, res);
          return;
        }
        if (oneTimeTokenMap.get(req.user) !== requestedOneTimeToken) {
          util.handleBadRequest(req, res);
          return;
        }
        console.info(`送信されました: ${content}`);
        await prisma.post.create({
          data: {
            content,
            postedBy: req.user
          }
        });
        oneTimeTokenMap.delete(req.user);
        handleRedirectPosts(req, res);
      });
      break;
    default:
      util.handleBadRequest(req, res);
      break;
  }
}

function handleRedirectPosts(req, res) {
  res.writeHead(303, {
    'Location': '/posts'
  });
  res.end();
}

function handleDelete(req, res) {
  switch (req.method) {
    case 'POST':
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      }).on('end', async () => {
        const params = new URLSearchParams(body);
        const id = parseInt(params.get('id'));
        const requestedOneTimeToken = params.get('oneTimeToken');
        if (!id) {
          util.handleBadRequest(req, res);
          return;
        }
        if (!requestedOneTimeToken) {
          util.handleBadRequest(req, res);
          return;
        }
        if (oneTimeTokenMap.get(req.user) !== requestedOneTimeToken) {
          util.handleBadRequest(req, res);
          return;
        }
        const post = await prisma.post.findUnique({
          where: { id }
        });
        if (!post) {
          util.handleBadRequest(req, res);
          return;
        }
        if (req.user === post.postedBy || req.user === 'admin') {
          await prisma.post.delete({
            where: { id }
          });
          console.info(
            `削除されました: user: ${req.user}, ` +
              `remoteAddress: ${req.socket.remoteAddress}, ` +
              `userAgent: ${req.headers['user-agent']} `
          );
          oneTimeTokenMap.delete(req.user);
          handleRedirectPosts(req, res);
        }
      });
      break;
    default:
      util.handleBadRequest(req, res);
      break;
  }
}

async function handleLike(req, res) {
  if (req.method !== 'POST') {
    util.handleBadRequest(req, res);
    return;
  }

  let body = '';

  req.on('data', chunk => {
    body += chunk;
  });

  req.on('end', async () => {
    const params = new URLSearchParams(body);
    const postId = Number(params.get('postId'));
    const token = params.get('oneTimeToken');

    if (!Number.isInteger(postId) || postId <= 0 ||
        oneTimeTokenMap.get(req.user) !== token) {
      util.handleBadRequest(req, res);
      return;
    }

    const post = await prisma.post.findUnique({
      where: { id: postId }
    });

    if (!post) {
      util.handleBadRequest(req, res);
      return;
    }

    const existingLike = await prisma.like.findUnique({
      where: {
        postId_user: {
          postId,
          user: req.user
        }
      }
    });

    if (existingLike) {
      // すでにいいねしている場合は解除
      await prisma.like.delete({
        where: {
          postId_user: {
            postId,
            user: req.user
          }
        }
      });
    } else {
      // いいねを登録
      await prisma.like.create({
        data: {
          postId,
          user: req.user
        }
      });
    }

    oneTimeTokenMap.delete(req.user);
    handleRedirectPosts(req, res);
  });
}

async function handleReply(req, res) {
  if (req.method !== 'POST') {
    util.handleBadRequest(req, res);
    return;
  }

  let body = '';

  req.on('data', chunk => {
    body += chunk;
  });

  req.on('end', async () => {
    const params = new URLSearchParams(body);

    const postId = Number(params.get('postId'));
    const content = params.get('content');
    const token = params.get('oneTimeToken');

    // 返信先のIDを取得
    const parentReplyId = params.get('parentReplyId')
      ? Number(params.get('parentReplyId'))
      : null;

    // 基本的な入力チェック
    if (
      !Number.isInteger(postId) ||
      postId <= 0 ||
      !content ||
      !content.trim() ||
      oneTimeTokenMap.get(req.user) !== token
    ) {
      util.handleBadRequest(req, res);
      return;
    }

    // 元の投稿が存在するか確認
    const post = await prisma.post.findUnique({
      where: { id: postId }
    });

    if (!post) {
      util.handleBadRequest(req, res);
      return;
    };

    // 返信先が指定されている場合
    if (parentReplyId !== null) {

      if (
        !Number.isInteger(parentReplyId) ||
        parentReplyId <= 0
      ) {
        util.handleBadRequest(req, res);
        return;
      }

      // 返信先を取得
      const parentReply = await prisma.reply.findUnique({
        where: {
          id: parentReplyId
        }
      });

      // 返信先の存在・所属・階層を確認
      if (
        !parentReply ||
        parentReply.postId !== postId ||
        parentReply.parentReplyId !== null
      ) {
        util.handleBadRequest(req, res);
        return;
      }
    }

    // 返信を登録
    await prisma.reply.create({
      data: {
        postId,
        parentReplyId,
        content: content.trim(),
        postedBy: req.user
      }
    });

    oneTimeTokenMap.delete(req.user);

    handleRedirectPosts(req, res);
  });
};

module.exports = {
  handle,
  handleDelete,
  handleLike,
  handleReply,
};