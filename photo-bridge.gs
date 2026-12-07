// 【Claude（Anthropic）制作 · 算鱼账 第三阶段】
// photo-bridge.gs —— Google Apps Script：把单据照片存进你自己的 Google Drive
//
// 设定方法（README 有图文步骤）：
//   1. 打开 script.google.com → 新项目 → 把这整个文件贴进去
//   2. 左边「项目设置」→「脚本属性」→ 新增属性：BRIDGE_SECRET = 跟 Worker 一样的那串乱码
//   3. 右上「部署」→「新部署」→ 类型选「网页应用」
//      执行身份：我；谁可以访问：任何人 → 部署 → 授权 → 复制网页应用网址
//   4. 把网址设成 Worker 的 BRIDGE_URL
//
// 只有带对密钥的请求才会动 Drive；网址被别人知道也没用
// 照片存在：我的云端硬盘 / 算鱼账照片 / 2026-11 / 2026-11-24_渔船A_单号12_<照片编号>.jpg

var ROOT = '算鱼账照片';

function doPost(e) {
  var req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return reply({ ok: false });
  }
  var secret = PropertiesService.getScriptProperties().getProperty('BRIDGE_SECRET');
  if (!secret || secret.length < 32 || !sameText(req.secret, secret)) return reply({ ok: false }); // 不说原因
  try {
    if (req.action === 'put') return reply(put(req));
    if (req.action === 'get') return reply(get(req));
  } catch (err) {
    return reply({ ok: false });
  }
  return reply({ ok: false });
}

// 存照片：同一个照片编号只会存一份（重试不会变两张）
function put(req) {
  if (!/^[\w-]{1,64}$/.test(req.photoId) || !/^\d{4}-\d{2}$/.test(req.folder)) return { ok: false };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var folder = subFolder(subFolder(DriveApp.getRootFolder(), ROOT), req.folder);
    var found = folder.searchFiles("title contains '" + req.photoId + "' and trashed = false");
    if (found.hasNext()) return { ok: true, fileId: found.next().getId() };
    var blob = Utilities.newBlob(Utilities.base64Decode(req.dataBase64), 'image/jpeg', String(req.name).slice(0, 120));
    return { ok: true, fileId: folder.createFile(blob).getId() };
  } finally {
    lock.releaseLock();
  }
}

// 拿照片：只认这个文件夹底下的文件
function get(req) {
  var file = DriveApp.getFileById(String(req.fileId));
  var parents = file.getParents();
  if (!parents.hasNext() || !isUnderRoot(parents.next())) return { ok: false };
  return { ok: true, dataBase64: Utilities.base64Encode(file.getBlob().getBytes()) };
}

function isUnderRoot(folder) {
  var p = folder.getParents();
  return p.hasNext() && p.next().getName() === ROOT;
}

function subFolder(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

// 逐字比对（不因为提早结束而透露哪一位错）
function sameText(a, b) {
  a = String(a || '');
  var diff = a.length ^ b.length;
  for (var i = 0; i < b.length; i++) diff |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ b.charCodeAt(i);
  return diff === 0;
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
