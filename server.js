const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  pingInterval: 25000,
  pingTimeout: 60000
});

app.use(express.static(path.join(__dirname, 'public')));

const USED_TARGETS_FILE = path.join(__dirname, 'used_targets.json');
const ADMIN_STATS_FILE = path.join(__dirname, 'admin_stats.json');
const ADMIN_PASSWORD = '1';

function isAdminUser(name) {
  return (name || '').trim().toLowerCase() === 'trungdq';
}

function sanitizeCharacter(c) {
  const src = c && typeof c === 'object' ? c : {};
  return {
    hair: String(src.hair || 'none').slice(0, 24),
    glasses: String(src.glasses || 'none').slice(0, 24),
    outfit: String(src.outfit || 'none').slice(0, 24),
    shoes: String(src.shoes || 'none').slice(0, 24)
  };
}

// ================= THỐNG KÊ QUẢN LÝ (ACC Trungdq) =================
let adminStats = {
  serverStartedAt: Date.now(),
  totalLogins: 0,
  totalRoomsCreated: 0,
  loginLogs: [],
  roomLogs: []
};

function loadAdminStats() {
  try {
    if (fs.existsSync(ADMIN_STATS_FILE)) {
      const saved = JSON.parse(fs.readFileSync(ADMIN_STATS_FILE, 'utf8'));
      adminStats.totalLogins = Number(saved.totalLogins) || 0;
      adminStats.totalRoomsCreated = Number(saved.totalRoomsCreated) || 0;
      adminStats.loginLogs = Array.isArray(saved.loginLogs) ? saved.loginLogs.slice(0, 200) : [];
      adminStats.roomLogs = Array.isArray(saved.roomLogs) ? saved.roomLogs.slice(0, 200) : [];
    }
  } catch (e) {}
}

function saveAdminStats() {
  try {
    fs.writeFileSync(ADMIN_STATS_FILE, JSON.stringify({
      totalLogins: adminStats.totalLogins,
      totalRoomsCreated: adminStats.totalRoomsCreated,
      loginLogs: adminStats.loginLogs.slice(0, 200),
      roomLogs: adminStats.roomLogs.slice(0, 200)
    }, null, 2), 'utf8');
  } catch (e) {}
}

loadAdminStats();

// ================= CẤU HÌNH 2 GEMINI API KEY =================
// 1. API CŨ: Quản trò (Chọn chủ đề, bốc nhân vật không trùng & chấm/công bố kết quả)
const API_GAMEMASTER_KEY = [
  "AQ",
  "Ab8RN6LN_YaX7XDjf57tn3vuLb9ElSJMh4yvsvMoy656cN3d_w"
].join(".");

// 2. API MỚI: Đối thủ AI Thám Tử (Trả lời trung thực & suy luận đặt câu hỏi Yes/No)
const API_OPPONENT_KEY = [
  "AQ",
  "Ab8RN6JL4-HHio2luYxQteDiY-KU-Aa6MPHA5Y8sW291x5oPQg"
].join(".");

const cachedModelsByKey = {};

// ================= TỰ ĐỘNG TEST API KHI CÓ NGƯỜI ĐẦU TIÊN VÀO =================
let apiStatus = {
  state: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
  message: 'Đang load API vui lòng chờ...',
  lastChecked: 0
};
let apiTestPromise = null;

function broadcastApiStatus() {
  io.emit('api_status_update', apiStatus);
}

async function ensureApiTested(force = false) {
  if (!force && apiStatus.state === 'ready' && (Date.now() - apiStatus.lastChecked < 15 * 60 * 1000)) {
    return apiStatus;
  }
  if (apiTestPromise) return apiTestPromise;

  apiStatus = { state: 'loading', message: 'Đang load API vui lòng chờ...', lastChecked: Date.now() };
  broadcastApiStatus();

  apiTestPromise = (async () => {
    try {
      await Promise.all([
        callGeminiText(API_OPPONENT_KEY, 'Chỉ trả lời đúng 1 chữ OK.', 'ping', 0.1, 12000),
        callGeminiText(API_GAMEMASTER_KEY, 'Chỉ trả lời đúng 1 chữ OK.', 'ping', 0.1, 12000)
      ]);
      apiStatus = { state: 'ready', message: '', lastChecked: Date.now() };
      broadcastApiStatus();
    } catch (err) {
      console.error('Test API loi:', err.message);
      apiStatus = { state: 'error', message: 'Đang load API vui lòng chờ... (thử lại)', lastChecked: Date.now() };
      broadcastApiStatus();
      setTimeout(() => {
        if (apiStatus.state === 'error' && io.engine.clientsCount > 0) {
          ensureApiTested(true);
        }
      }, 6000);
    } finally {
      apiTestPromise = null;
    }
    return apiStatus;
  })();

  return apiTestPromise;
}

const VALID_ANSWERS = ['YES', 'NO', 'MAYBE', 'PROBABLY_NO', 'DONT_KNOW'];

const ANSWER_LABELS_VI = {
  YES: 'CÓ (YES)',
  NO: 'KHÔNG (NO)',
  MAYBE: 'CÓ THỂ',
  PROBABLY_NO: 'HÌNH NHƯ KHÔNG',
  DONT_KNOW: 'KHÔNG BIẾT'
};

// Danh sách từ phân loại chung (không phải tên riêng nhân vật/hãng/món ăn)
const GENERIC_ATTRIBUTE_WORDS = [
  'nam', 'nu', 'nam gioi', 'nu gioi', 'dan ong', 'phu nu', 'con trai', 'con gai',
  'nguoi viet', 'viet nam', 'chau a', 'chau au', 'chau my', 'chau phi', 'han quoc', 'nhat ban', 'trung quoc', 'my', 'duc', 'phap', 'anh', 'y', 'thai lan', 'dong nam a',
  'ca si', 'rapper', 'dien vien', 'streamer', 'youtuber', 'tiktoker', 'mc', 'danh hai', 'dao dien', 'nhac si', 'hoa hau', 'nguoi mau', 'cau thu', 'van dong vien', 'ty phu', 'doanh nhan', 'chinh tri gia', 'nha khoa hoc', 'danh tuong', 'hoang de', 'vua', 'anh hung', 'quan su', 'idol', 'kol', 'nghe si', 'nhom nhac', 'than tuong', 'nha phat minh', 'hoa si', 'nha van',
  'con nguoi', 'nguoi that', 'nguoi noi tieng', 'nhan vat hu cau', 'nhan vat chinh', 'phan dien', 'sieu anh hung', 'anime', 'manga', 'game', 'truyen tranh',
  'hang xe', 'xe dien', 'xe sang', 'sieu xe', 'xe pho thong', 'xe the thao', 'xe gia dinh', 'o to', 'thuong hieu', 'cong ty', 'tap doan', 'mon an', 'mon nuoc', 'mon kho', 'an vat', 'dong vat', 'quoc gia', 'dia danh',
  'dang con song', 'con song', 'da mat', 'tre', 'gen z', '9x', '8x', '7x', 'doc than', 'da ket hon', 'co vo', 'co chong', 'co con',
  'am nhac', 'dien anh', 'the thao', 'bong da', 'cong nghe', 'lich su', 'thoi trang', 'hai huoc', 'drama', 'scandal', 'noi tieng', 'mien bac', 'mien nam', 'mien trung', 'ha noi', 'sai gon', 'tp hcm'
];

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const data = await res.json();
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function getAvailableGeminiModels(apiKey) {
  try {
    const data = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`,
      { headers: { 'x-goog-api-key': apiKey } },
      10000
    );
    if (!data?.models) return [];

    const validModels = data.models
      .filter(m =>
        Array.isArray(m.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes('generateContent') &&
        !/embedding|imagen|veo|tts|audio|vision|aqa|bisect/i.test(m.name)
      )
      .map(m => m.name.replace(/^models\//, ''));

    validModels.sort((a, b) => {
      const aFlash = a.includes('flash') ? 0 : 1;
      const bFlash = b.includes('flash') ? 0 : 1;
      return aFlash - bFlash;
    });

    return validModels;
  } catch (e) {
    console.error('Loi lay danh sach model:', e.message);
    return [];
  }
}

async function callGeminiText(apiKey, systemInstruction, userPrompt, temperature = 0.8, timeoutMs = 15000) {
  const key = (apiKey || '').trim();
  if (!key) throw new Error('Thieu API Key');

  let candidates = [];
  if (cachedModelsByKey[key]) candidates.push(cachedModelsByKey[key]);

  if (candidates.length === 0) {
    const discovered = await getAvailableGeminiModels(key);
    candidates = [...new Set([
      ...discovered,
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash',
      'gemini-flash-latest'
    ])];
  } else {
    candidates.push('gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest');
    candidates = [...new Set(candidates)];
  }

  let lastErr = '';
  const fullPrompt = `${systemInstruction}\n\n${userPrompt}`;

  for (const modelName of candidates) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${key}`;
      const data = await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: fullPrompt }] }],
          generationConfig: {
            maxOutputTokens: 1200,
            temperature
          }
        })
      }, timeoutMs);

      if (data?.error) {
        lastErr = `[${modelName}] ${data.error.message}`;
        if (cachedModelsByKey[key] === modelName) delete cachedModelsByKey[key];
        continue;
      }

      const parts = data?.candidates?.[0]?.content?.parts || [];
      const textParts = parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text);
      const text = (textParts.join('\n') || parts[0]?.text || '').trim();
      if (text) {
        cachedModelsByKey[key] = modelName;
        return text;
      }
    } catch (err) {
      lastErr = err.name === 'AbortError' ? `[${modelName}] Timeout` : err.message;
      if (cachedModelsByKey[key] === modelName) delete cachedModelsByKey[key];
    }
  }

  throw new Error(lastErr || 'Khong goi duoc Gemini API');
}

function extractJSON(rawText) {
  if (!rawText) return null;
  let cleaned = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    return null;
  }
}

function normalizeVN(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Phát hiện nếu AI hỏi đích danh tên đối tượng ("Có phải là [Tên] không?") thay vì chốt đáp án
function detectDirectNameQuestion(qText, targetSecret) {
  const cleanQ = (qText || '').trim();
  const qNorm = normalizeVN(cleanQ);

  const targetNames = [targetSecret?.name, ...(targetSecret?.aliases || [])].filter(Boolean);
  for (const tn of targetNames) {
    const tnNorm = normalizeVN(tn);
    if (tnNorm.length >= 3 && new RegExp(`(^|\\s)${escapeRegex(tnNorm)}(\\s|$)`).test(qNorm)) {
      return { isDirectName: true, extractedName: tn };
    }
  }

  const pattern = /(?:có phải(?:\s+là)?|phải là|đáp án(?:\s+của bạn)?(?:\s+có phải)?\s+là|nhân vật(?:\s+này|\s+của bạn)?(?:\s+có phải)?\s+là|đối tượng(?:\s+này|\s+của bạn)?(?:\s+có phải)?\s+là|hãng(?:\s+xe)?(?:\s+này)?(?:\s+có phải)?\s+là|món(?:\s+ăn)?(?:\s+này)?(?:\s+có phải)?\s+là|người này(?:\s+có phải)?\s+là|tên(?:\s+của)?(?:\s+nhân vật này|\s+người này)?\s+là)\s+["'“”]?([^?,"'“”]{2,44}?)["'“”]?\s*(?:không|ko|k|phải không|đúng không|nhỉ|chứ|\?)+$/i;
  const m = cleanQ.match(pattern);
  if (m && m[1]) {
    const candidate = m[1]
      .trim()
      .replace(/^(là|một|người|ca sĩ|rapper|diễn viên|streamer|hãng|xe|vua|đại tướng|nghệ sĩ|tỷ phú|cầu thủ|món)\s+/i, '')
      .trim();
    const candNorm = normalizeVN(candidate);
    if (candNorm.length >= 2 && candNorm.split(' ').length <= 5) {
      const isGeneric = GENERIC_ATTRIBUTE_WORDS.some(w =>
        candNorm === w || candNorm.startsWith(w + ' ') || candNorm.endsWith(' ' + w)
      );
      const startsWithUpper = /^[A-ZĐÀÁẢÃẠÂẤẦẨẪẬĂẮẰẲẴẶÈÉẺẼẸÊẾỀỂỄỆÌÍỈĨỊÒÓỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÙÚỦŨỤƯỨỪỬỮỰỲÝỶỸỴ]/.test(candidate);
      if (!isGeneric && startsWithUpper) {
        return { isDirectName: true, extractedName: candidate };
      }
    }
  }

  return { isDirectName: false, extractedName: '' };
}

// ================= BỘ NHỚ CHỐNG TRÙNG NHÂN VẬT TOÀN CỤC =================
let usedTargetsByTopic = {};

function loadUsedTargets() {
  try {
    if (fs.existsSync(USED_TARGETS_FILE)) {
      usedTargetsByTopic = JSON.parse(fs.readFileSync(USED_TARGETS_FILE, 'utf8'));
    }
  } catch (e) {
    usedTargetsByTopic = {};
  }
}

function saveUsedTargets() {
  try {
    fs.writeFileSync(USED_TARGETS_FILE, JSON.stringify(usedTargetsByTopic, null, 2), 'utf8');
  } catch (e) {}
}

function getBlockedTargets(topicKey, roomUsed = []) {
  const globalList = Array.isArray(usedTargetsByTopic[topicKey]) ? usedTargetsByTopic[topicKey] : [];
  const allGlobal = Object.values(usedTargetsByTopic).flat().slice(-40);
  return [...new Set([...roomUsed, ...globalList, ...allGlobal])].slice(-100);
}

function rememberUsedTargets(topicKey, names = []) {
  if (!Array.isArray(usedTargetsByTopic[topicKey])) {
    usedTargetsByTopic[topicKey] = [];
  }
  for (const n of names) {
    if (!n) continue;
    const exists = usedTargetsByTopic[topicKey].some(x => normalizeVN(x) === normalizeVN(n));
    if (!exists) usedTargetsByTopic[topicKey].push(n);
  }
  if (usedTargetsByTopic[topicKey].length > 120) {
    usedTargetsByTopic[topicKey] = usedTargetsByTopic[topicKey].slice(-120);
  }
  saveUsedTargets();
}

loadUsedTargets();

// ================= CẤU HÌNH CHỦ ĐỀ + NHÁNH PHỤ CHỐNG TRÙNG =================
const TOPIC_CONFIGS = {
  hot_drama: {
    guide: 'ƯU TIÊN CAO NHẤT: Nhân vật nghệ sĩ, ca sĩ, rapper, streamer, KOL, diễn viên, nhân vật giải trí có drama, scandal hoặc siêu hot tại Việt Nam & thế giới.',
    subAngles: [
      'Ca sĩ nhạc Pop / Ballad Việt Nam nổi tiếng hoặc có lùm xùm mạng xã hội',
      'Rapper Việt Nam (Rap Việt, Anh Trai Say Hi, Anh Trai Vượt Ngàn Chông Gai, Underground)',
      'Streamer, YouTuber, TikToker Việt Nam nổi tiếng hay tạo trend hoặc drama',
      'Diễn viên điện ảnh, MC, danh hài Việt Nam phủ sóng mạnh trên truyền thông',
      'Thần tượng K-Pop (Hàn Quốc) hoặc nghệ sĩ C-Biz (Trung Quốc) có fan đông đảo tại Việt Nam',
      'Ca sĩ / Rapper / Diễn viên Hollywood (US-UK) thường xuyên gây bão truyền thông quốc tế',
      'Cầu thủ bóng đá, vận động viên hoặc tỷ phú công nghệ nổi tiếng thế giới hay lên mặt báo',
      'Hoa hậu, người mẫu, doanh nhân hoặc nhân vật mạng xã hội Việt Nam gây chú ý lớn'
    ]
  },
  vn_showbiz: {
    guide: 'BẮT BUỘC: Nghệ sĩ, ca sĩ, rapper, streamer, MC, diễn viên, Hoa hậu hoặc KOL nổi tiếng tại Việt Nam.',
    subAngles: [
      'Ca sĩ trẻ Gen Z và thế hệ 9x nổi bật của V-Pop',
      'Ca sĩ gạo cội / Ngôi sao hạng A lâu năm của V-Pop',
      'Rapper và Producer đình đám tại Việt Nam',
      'Streamer, YouTuber, Creator nổi tiếng của cộng đồng mạng Việt',
      'MC, danh hài, đạo diễn, diễn viên điện ảnh trăm tỷ Việt Nam',
      'Hoa hậu, người đẹp, KOL từng gây sốt hoặc có câu chuyện ồn ào trên báo chí Việt'
    ]
  },
  global_star: {
    guide: 'BẮT BUỘC: Ngôi sao giải trí, ca sĩ, diễn viên, vận động viên, tỷ phú hoặc nhân vật công chúng toàn cầu.',
    subAngles: [
      'Ngôi sao nhạc Pop / Rap US-UK nổi tiếng toàn cầu',
      'Thần tượng K-Pop đình đám từ các nhóm nhạc lớn Hàn Quốc',
      'Diễn viên Hollywood hạng A gắn liền với các bom tấn điện ảnh',
      'Siêu sao bóng đá, bóng rổ, thể thao huyền thoại thế giới',
      'Tỷ phú công nghệ, doanh nhân có sức ảnh hưởng lớn toàn cầu',
      'Ngôi sao điện ảnh / âm nhạc Hoa ngữ hoặc Châu Á cực nổi tiếng tại Việt Nam'
    ]
  },
  anime: {
    guide: 'BẮT BUỘC: Nhân vật trong Anime / Manga Nhật Bản nổi tiếng (KHÔNG chọn siêu anh hùng Mỹ hay nhân vật game). Ưu tiên các bộ nổi tiếng tại Việt Nam.',
    subAngles: [
      'Nhân vật trong các bộ Shonen kinh điển (One Piece, Naruto, Dragon Ball, Bleach, Hunter x Hunter)',
      'Nhân vật trong Anime hành động hiện đại siêu hot (Jujutsu Kaisen, Kimetsu no Yaiba, Attack on Titan, One Punch Man, Chainsaw Man, Black Clover, Sakamoto Days, Baki)',
      'Nhân vật trong Anime Isekai / Fantasy nổi tiếng (Tensei Shitara Slime Datta Ken, Mushoku Tensei, Re:Zero, Overlord, Sword Art Online, Seven Deadly Sins)',
      'Nhân vật trong truyện tranh tuổi thơ quen thuộc tại Việt Nam (Doraemon, Thám Tử Lừng Danh Conan, Cậu Bé Bút Chì, Pokemon, Yu-Gi-Oh!)',
      'Các nhân vật phản diện, thầy giáo hoặc nhân vật phụ cực kỳ nổi tiếng trong Anime/Manga'
    ]
  },
  vn_food: {
    guide: 'BẮT BUỘC: Các món ăn truyền thống, đặc sản vùng miền, món ăn đường phố hoặc món ăn vặt nổi tiếng của Việt Nam.',
    subAngles: [
      'Các món nước, bún, phở, mì trứ danh 3 miền Việt Nam (Phở, Bún bò Huế, Bún chả, Bún riêu, Hủ tiếu, Mì Quảng, Cao lầu, Bánh canh...)',
      'Các món cơm, xôi, bánh mặn truyền thống (Cơm tấm, Bánh mì, Bánh chưng, Bánh xèo, Bánh cuốn, Xôi xéo, Cơm gà...)',
      'Các món ăn vặt đường phố giới trẻ Việt Nam cực mê (Bánh tráng trộn, Bánh tráng nướng, Nem chua rán, Chân gà sả tắc, Trứng vịt lộn, Chè, Tào phớ...)',
      'Các món đặc sản vùng miền, món nhậu hoặc món cỗ ngày Tết (Thịt kho tàu, Chả cá Lã Vọng, Gỏi cuốn, Bò lá lốt, Nem nướng Nha Trang, Gà nướng cơm lam...)'
    ]
  },
  car_brands: {
    guide: 'BẮT BUỘC: Các hãng xe hơi (ô tô) nổi tiếng trên thế giới và Việt Nam.',
    subAngles: [
      'Hãng xe hơi phổ thông Nhật Bản và Hàn Quốc rất phổ biến tại Việt Nam',
      'Hãng xe sang đến từ Đức và Châu Âu',
      'Hãng siêu xe thể thao huyền thoại của Ý, Anh, Pháp',
      'Hãng xe điện hiện đại và hãng xe Mỹ nổi tiếng',
      'Hãng xe địa hình, SUV mạnh mẽ hoặc thương hiệu xe đang hot tại thị trường Việt Nam'
    ]
  },
  history: {
    guide: 'BẮT BUỘC: Nhân vật lịch sử nổi tiếng của Việt Nam hoặc thế giới (danh tướng, vua chúa, nhà khoa học, danh nhân văn hóa).',
    subAngles: [
      'Anh hùng dân tộc, danh tướng, vua chúa kiệt xuất trong lịch sử Việt Nam',
      'Nhà khoa học, nhà phát minh làm thay đổi lịch sử nhân loại',
      'Hoàng đế, danh tướng, nhân vật chính trị lừng danh lịch sử Châu Âu & Châu Á cổ đại',
      'Danh họa, nhạc sĩ cổ điển, nhà văn, triết gia huyền thoại thế giới',
      'Nhân vật lịch sử thời Tam Quốc / Phong kiến Trung Hoa cực quen thuộc với người Việt'
    ]
  },
  anime_game: {
    guide: 'BẮT BUỘC: Nhân vật hư cấu cực nổi tiếng trong Siêu anh hùng Marvel/DC hoặc Game nổi tiếng.',
    subAngles: [
      'Siêu anh hùng và phản diện nổi tiếng của vũ trụ Marvel Comics / MCU',
      'Siêu anh hùng và phản diện nổi tiếng của vũ trụ DC Comics',
      'Nhân vật biểu tượng trong các tựa game nổi tiếng (Liên Minh, Liên Quân, GTA, Mario, Genshin, God of War, PUBG...)'
    ]
  },
  random: {
    guide: 'NGẪU NHIÊN ĐA DẠNG: Có thể là con người HOẶC thương hiệu/đồ vật/món ăn/hãng xe/địa danh/phim ảnh nổi tiếng mà người Việt đều quen thuộc.',
    subAngles: [
      'Các món ăn đặc sản nổi tiếng của Việt Nam và thế giới',
      'Các hãng công nghệ, điện thoại, mạng xã hội nổi tiếng toàn cầu',
      'Các quốc gia hoặc địa danh du lịch biểu tượng trên thế giới',
      'Các loài động vật quen thuộc hoặc thú vị',
      'Các hãng xe hơi, hãng thời trang hoặc chuỗi đồ ăn nhanh nổi tiếng',
      'Các nhân vật giải trí, nghệ sĩ hoặc nhân vật hư cấu cực kỳ nổi tiếng'
    ]
  }
};

// ================= KHO DỮ LIỆU SẴN (55+ ANIME, 55+ MÓN ĂN VN & KHO CÁC CHỦ ĐỀ KHÁC) =================
const FALLBACK_DECKS = {
  vn_showbiz: {
    topicName: 'Nghệ Sĩ & Nhân Vật Hot Showbiz Việt',
    topicDescription: 'Ca sĩ, rapper, diễn viên, streamer và KOL Việt Nam nổi tiếng hoặc từng tạo bão mạng xã hội.',
    items: [
      { name: 'Sơn Tùng M-TP', aliases: ['Son Tung', 'MTP', 'Nguyen Thanh Tung'], facts: ['Ca sĩ quê Thái Bình, chủ tịch công ty giải trí riêng', 'Nổi tiếng với Lạc Trôi, Hãy Trao Cho Anh, Chúng Ta Của Hiện Tại', 'Phong cách âm nhạc hiện đại, cực kỳ kín tiếng đời tư'] },
      { name: 'Jack - J97', aliases: ['Jack', 'J97', 'Trinh Tran Phuong Tuan'], facts: ['Ca sĩ quê Bến Tre, nổi lên từ Hồng Nhan, Bạc Phận, Sóng Gió', 'Cộng đồng fan mang tên Đóm', 'Từng dính nhiều ồn ào đời tư và tranh cãi trên mạng xã hội'] },
      { name: 'Trấn Thành', aliases: ['Tran Thanh', 'Huynh Tran Thanh'], facts: ['MC, diễn viên, đạo diễn loạt phim trăm tỷ (Bố Già, Nhà Bà Nữ, Mai)', 'Kết hôn với nữ ca sĩ gốc Hàn Quốc Hari Won', 'Nổi tiếng hoạt ngôn và hay xúc động trên sóng truyền hình'] },
      { name: 'Độ Mixi', aliases: ['Do Mixi', 'Phung Thanh Do', 'Toc Truong'], facts: ['Streamer hàng đầu Việt Nam quê Cao Bằng', 'Trưởng nhóm Refund Gaming, hay livestream tâm sự và chơi game', 'Sở hữu cộng đồng fan Bộ Tộc đông đảo nhất nhì Việt Nam'] },
      { name: 'HIEUTHUHAI', aliases: ['Hieu Thu Hai', 'Tran Minh Hieu'], facts: ['Rapper sinh năm 1999 thuộc tổ đội GERDNANG', 'Quán quân Anh Trai Say Hi, thành viên 2 Ngày 1 Đêm', 'Sở hữu các bản hit Ngủ Một Mình, Không Thể Say'] },
      { name: 'Đen Vâu', aliases: ['Den Vau', 'Nguyen Duc Cuong'], facts: ['Rapper từng làm công nhân vệ sinh bãi biển ở Hạ Long', 'Nổi tiếng với Lối Nhỏ, Mang Tiền Về Cho Mẹ, Nấu Ăn Cho Em', 'Gắn liền với phong cách mộc mạc và các dự án thiện nguyện'] },
      { name: 'Mỹ Tâm', aliases: ['My Tam', 'Hoa Mi Toc Nau'], facts: ['Nữ ca sĩ hạng A quê Đà Nẵng, biệt danh Họa mi tóc nâu', 'Sở hữu loạt liveshow Tri Âm hàng chục nghìn khán giả', 'Nổi tiếng với Ước Gì, Đừng Hỏi Em, Người Hãy Quên Em Đi'] },
      { name: 'SOOBIN', aliases: ['Soobin Hoang Son', 'Nguyen Huynh Son'], facts: ['Nam ca sĩ, nhạc sĩ thuộc SpaceSpeakers xuất thân từ Hà Nội', 'Gây bão trở lại nhờ chương trình Anh Trai Vượt Ngàn Chông Gai', 'Nổi tiếng với Phía Sau Một Cô Gái, Giá Như'] },
      { name: 'Hòa Minzy', aliases: ['Hoa Minzy', 'Nguyen Thi Hoa'], facts: ['Nữ ca sĩ quê Bắc Ninh, quán quân Học Viện Ngôi Sao', 'Nổi tiếng với Rời Bỏ, Không Thể Cùng Nhau Suốt Kiếp, Thị Mầu', 'Tính cách hài hước, thân thiết với gia đình Hoa Dâm Bụt'] },
      { name: 'Binz', aliases: ['Le Nguyen Trung Dan', 'Xuan Dan'], facts: ['Rapper thuộc SpaceSpeakers từng làm HLV Rap Việt', 'Nổi tiếng với Bigcityboi, OK, Hit Me Up', 'Gắn liền với màu hồng và phong cách lãng tử'] },
      { name: 'ViruSs', aliases: ['Viruss', 'Dang Tien Hoang'], facts: ['Streamer, nhạc sĩ, reaction YouTuber nổi tiếng', 'Tác giả bản hit Thằng Điên, Trời Giấu Trời Mang Đi', 'Thường xuyên gây tranh luận sôi nổi trên mạng xã hội'] },
      { name: 'Bích Phương', aliases: ['Bich Phuong', 'Bui Thi Bich Phuong'], facts: ['Nữ ca sĩ quê Quảng Ninh nổi tiếng với tính cách lầy lội', 'Sở hữu các bản hit Bùa Yêu, Đi Đu Đưa Đi, Bao Giờ Lấy Chồng', 'Được fan gọi là thánh lầy V-Pop'] }
    ]
  },
  global_star: {
    topicName: 'Ngôi Sao & Nhân Vật Nổi Tiếng Toàn Cầu',
    topicDescription: 'Ca sĩ, diễn viên, vận động viên và tỷ phú quốc tế quen mặt với khán giả Việt Nam.',
    items: [
      { name: 'Taylor Swift', aliases: ['Taylor'], facts: ['Nữ ca sĩ nhạc Pop/Country người Mỹ sở hữu The Eras Tour tỷ đô', 'Đạt kỷ lục nhiều giải Grammy Album của năm nhất', 'Nổi tiếng viết nhạc từ chuyện tình cảm và cuộc chiến bản quyền'] },
      { name: 'Elon Musk', aliases: ['Musk'], facts: ['Tỷ phú gốc Nam Phi, CEO Tesla và SpaceX', 'Chủ sở hữu mạng xã hội X (Twitter cũ) và công ty xAI', 'Liên tục gây tranh cãi vì các phát ngôn trên mạng xã hội'] },
      { name: 'Cristiano Ronaldo', aliases: ['CR7', 'Ronaldo'], facts: ['Siêu sao bóng đá người Bồ Đào Nha giành 5 Quả Bóng Vàng', 'Từng khoác áo Man Utd, Real Madrid, Juventus và Al Nassr', 'Nổi tiếng với pha ăn mừng Siuuu kinh điển'] },
      { name: 'Lionel Messi', aliases: ['Messi', 'M10'], facts: ['Siêu sao bóng đá người Argentina vô địch World Cup 2022', 'Giữ kỷ lục 8 Quả Bóng Vàng trong lịch sử bóng đá', 'Huyền thoại CLB Barcelona, hiện thi đấu tại Mỹ cho Inter Miami'] },
      { name: 'G-Dragon', aliases: ['GD', 'Kwon Ji Yong'], facts: ['Trưởng nhóm huyền thoại BIGBANG của K-Pop', 'Biểu tượng thời trang toàn cầu, sáng lập PEACEMINUSONE', 'Được mệnh danh là Ông hoàng K-Pop'] },
      { name: 'Lisa (BLACKPINK)', aliases: ['Lisa', 'Lalisa Manobal'], facts: ['Nữ idol người Thái Lan thuộc nhóm nhạc nữ hàng đầu K-Pop', 'Sở hữu các bản hit solo Lalisa, Money, Rockstar', 'Lượng người theo dõi Instagram cao bậc nhất giới K-Pop'] },
      { name: 'MrBeast', aliases: ['Jimmy Donaldson'], facts: ['YouTuber cá nhân có lượng người đăng ký lớn nhất thế giới', 'Nổi tiếng với các thử thách tốn hàng triệu đô và làm từ thiện', 'Sở hữu thương hiệu sô-cô-la Feastables'] },
      { name: 'Jackie Chan', aliases: ['Thanh Long'], facts: ['Ngôi sao võ thuật hài huyền thoại gốc Hồng Kông', 'Nổi tiếng tự đóng các cảnh hành động mạo hiểm không cần thế thân', 'Từng nhận giải Oscar Thành tựu trọn đời'] }
    ]
  },
  anime: {
    topicName: 'Nhân Vật Anime & Manga Nhật Bản',
    topicDescription: 'Quy tụ các nhân vật chính, nhân vật phụ và phản diện nổi tiếng nhất trong các bộ Anime/Manga quen thuộc tại Việt Nam.',
    items: [
      { name: 'Monkey D. Luffy', aliases: ['Luffy', 'Mu Rom'], facts: ['Thuyền trưởng một băng hải tặc mơ ước tìm ra kho báu vĩ đại nhất', 'Cơ thể co giãn như cao su sau khi ăn một loại trái đặc biệt', 'Luôn đội chiếc mũ rơm và có vết sẹo nhỏ dưới mắt trái'] },
      { name: 'Roronoa Zoro', aliases: ['Zoro'], facts: ['Kiếm sĩ tóc xanh lá cực kỳ trung thành trong một băng hải tặc nổi tiếng', 'Sử dụng phong cách chiến đấu 3 thanh kiếm, một thanh ngậm ở miệng', 'Nổi tiếng với căn bệnh mù đường kinh niên dù đi đường thẳng'] },
      { name: 'Vinsmoke Sanji', aliases: ['Sanji'], facts: ['Đầu bếp tóc vàng lịch lãm với cặp lông mày xoăn đặc trưng', 'Chỉ dùng đôi chân bốc lửa để chiến đấu vì muốn giữ đôi tay nấu ăn', 'Nguyên tắc sống tuyệt đối không bao giờ đánh phụ nữ'] },
      { name: 'Tony Tony Chopper', aliases: ['Chopper'], facts: ['Bác sĩ nhỏ nhắn dễ thương của một băng hải tặc nổi tiếng', 'Là một chú tuần lộc mũi xanh biết nói tiếng người nhờ trái ác quỷ', 'Rất thích ăn kẹo bông và hay bị nhầm là con gấu trúc hoặc chồn'] },
      { name: 'Shanks Tóc Đỏ', aliases: ['Shanks', 'Toc Do'], facts: ['Một trong Tứ Hoàng đầy quyền lực trên biển cả dù không ăn trái ác quỷ', 'Bị mất cánh tay trái khi cứu một cậu bé khỏi quái vật biển', 'Có 3 vết sẹo dài trên mắt trái và là người tặng chiếc mũ rơm huyền thoại'] },
      { name: 'Son Goku', aliases: ['Goku', 'Kakarot'], facts: ['Chiến binh ngoài hành tinh lớn lên trên Trái Đất, cực mê đấu với kẻ mạnh', 'Sở hữu chiêu chưởng năng lượng màu xanh dương và khả năng biến tóc vàng', 'Ăn khỏe vô đối và đã nhiều lần cứu vũ trụ khỏi diệt vong'] },
      { name: 'Vegeta', aliases: ['Ca Dic', 'Cadic'], facts: ['Hoàng tử đầy kiêu hãnh của một chủng tộc chiến binh ngoài hành tinh', 'Ban đầu là kẻ thù nhưng về sau trở thành đồng đội và kình địch của nhân vật chính', 'Có mái tóc dựng ngược trán chữ M và kết hôn với một nữ thiên tài giàu có'] },
      { name: 'Piccolo', aliases: ['Pocolo', 'Picolo'], facts: ['Chiến binh da xanh lá đến từ hành tinh khác, có đôi tai nhọn và hai râu trên trán', 'Khởi đầu là đại ma vương nhưng sau lại trở thành người thầy tận tụy dạy con của đối thủ', 'Thường mặc áo choàng trắng nặng trịch và đội khăn xếp trên đầu'] },
      { name: 'Frieza', aliases: ['Fide', 'Dai de Fide'], facts: ['Bạo chúa vũ trụ tàn ác đứng sau vụ hủy diệt cả một hành tinh chiến binh', 'Sở hữu nhiều hình dạng biến đổi, nổi bật nhất là dạng cuối toàn thân trắng tím và dạng vàng kim', 'Giọng điệu lúc nào cũng lịch sự giả tạo nhưng cực kỳ độc ác'] },
      { name: 'Naruto Uzumaki', aliases: ['Naruto'], facts: ['Cậu bé mồ côi bị dân làng xa lánh vì mang trong mình phong ấn quái thú 9 đuôi', 'Ước mơ lớn nhất là trở thành người đứng đầu ngôi làng ninja', 'Mặc bộ đồ màu cam đen nổi bật và cực kỳ nghiện ăn mì Ramen'] },
      { name: 'Sasuke Uchiha', aliases: ['Sasuke'], facts: ['Thiên tài lạnh lùng sống sót sau vụ thảm sát cả gia tộc ninja danh giá', 'Sở hữu đôi mắt đỏ đặc biệt có khả năng sao chép nhẫn thuật và tạo lửa đen', 'Từng bỏ làng đi tìm sức mạnh trả thù anh trai trước khi trở về bảo vệ làng trong bóng tối'] },
      { name: 'Kakashi Hatake', aliases: ['Kakashi', 'Thay Kakashi'], facts: ['Người thầy ninja tóc bạc luôn đeo khẩu trang che kín nửa dưới khuôn mặt', 'Thường xuyên đi muộn và hay đọc tiểu thuyết người lớn ngay trước mặt học trò', 'Nổi danh với biệt danh Ninja Sao Chép nhờ một bên mắt đỏ che dưới băng trán'] },
      { name: 'Itachi Uchiha', aliases: ['Itachi'], facts: ['Thiên tài ninja từng gia nhập tổ chức phản diện mặc áo choàng mây đỏ', 'Chấp nhận mang tiếng phản bội cả gia tộc để giữ hòa bình cho ngôi làng và bảo vệ em trai', 'Bậc thầy ảo thuật gắn liền với hình ảnh đàn quạ đen'] },
      { name: 'Madara Uchiha', aliases: ['Madara'], facts: ['Huyền thoại ninja thời cổ đại từng cùng bạn thân sáng lập nên làng Lá', 'Một mình áp đảo cả liên minh hàng vạn nhẫn giả khi được hồi sinh trong đại chiến', 'Nổi tiếng với câu nói thể hiện sự bá đạo khi thả liên tiếp hai thiên thạch từ trên trời'] },
      { name: 'Gojo Satoru', aliases: ['Gojo', 'Thay Gojo'], facts: ['Người thầy mạnh nhất giới chú thuật sư, tính cách tự tin và hay trêu chọc học trò', 'Có mái tóc trắng, đôi mắt xanh lấp lánh và thường đeo bịt mắt đen', 'Sở hữu kỹ năng tạo khoảng cách vô hạn khiến mọi đòn đánh không thể chạm tới'] },
      { name: 'Ryomen Sukuna', aliases: ['Sukuna', 'Vua Nguyen Hon'], facts: ['Thực thể cổ đại tàn bạo được mệnh danh là Vua của các Lời Nguyền', 'Sức mạnh bị chia nhỏ và phong ấn trong 20 ngón tay khô bị nguyền rủa', 'Nổi tiếng với các nhát chém vô hình tàn phá cả một khu phố chỉ trong chớp mắt'] },
      { name: 'Yuji Itadori', aliases: ['Itadori', 'Yuji'], facts: ['Nam sinh cấp 3 tóc hồng có thể chất siêu phàm, rất giàu lòng trắc ẩn', 'Nuốt phải một ngón tay bị nguyền rủa để cứu bạn nên trở thành vật chứa của quỷ vương', 'Sử dụng võ thuật cận chiến kết hợp đòn đánh tia chớp đen cực mạnh'] },
      { name: 'Megumi Fushiguro', aliases: ['Megumi', 'Fushiguro'], facts: ['Học sinh chú thuật tóc đen dựng đứng, tính cách trầm tĩnh và nghiêm túc', 'Sử dụng thuật thức điều khiển bóng tối để triệu hồi các thức thần như chó sói, chim ưng', 'Thường xuyên sẵn sàng tung lá bài tẩy triệu hồi sinh vật mạnh nhất dù phải liều mạng'] },
      { name: 'Tanjiro Kamado', aliases: ['Tanjiro'], facts: ['Cậu bé kiếm sĩ nhân hậu gia nhập đội diệt quỷ sau bi kịch của cả gia đình', 'Luôn cõng chiếc hộp gỗ chứa em gái trên lưng khi đi làm nhiệm vụ', 'Có khứu giác siêu nhạy và mặc áo haori kẻ caro xanh lá - đen'] },
      { name: 'Nezuko Kamado', aliases: ['Nezuko'], facts: ['Cô bé bị biến thành quỷ nhưng vẫn giữ được nhân tính và bảo vệ con người', 'Luôn ngậm một ống tre màu xanh trên miệng và hồi sức bằng cách ngủ thay vì ăn thịt', 'Có thể thu nhỏ cơ thể chui vào hộp gỗ hoặc hóa lớn chiến đấu bằng lửa hồng'] },
      { name: 'Zenitsu Agatsuma', aliases: ['Zenitsu'], facts: ['Kiếm sĩ tóc vàng cực kỳ nhát gan, hễ gặp quỷ là khóc lóc đòi bỏ chạy', 'Chỉ bộc lộ sức mạnh thật sự khi rơi vào trạng thái ngất xỉu hoặc ngủ say', 'Chỉ dùng thành thạo đúng một thức duy nhất của hơi thở sấm sét nhưng đạt đến cảnh giới tối thượng'] },
      { name: 'Kyojuro Rengoku', aliases: ['Rengoku', 'Viem Tru'], facts: ['Kiếm sĩ cấp cao tóc vàng rực pha đỏ, tính cách nhiệt huyết và luôn cười sảng khoái', 'Rất thích ăn cơm hộp bento trên tàu hỏa và liên tục khen ngon', 'Hy sinh anh dũng trên chuyến tàu vô tận để bảo vệ toàn bộ hành khách'] },
      { name: 'Muzan Kibutsuji', aliases: ['Muzan', 'Chua Quy'], facts: ['Thủy tổ của toàn bộ loài quỷ, sống hàng nghìn năm và cực kỳ sợ ánh nắng mặt trời', 'Thường thay đổi ngoại hình thành quý ông mặc vest, phụ nữ hoặc trẻ em để ẩn náu', 'Rất giống một ông hoàng nhạc Pop nổi tiếng ngoài đời ở tạo hình mặc vest đội mũ trắng'] },
      { name: 'Doraemon', aliases: ['Do re mon', 'Meo May'], facts: ['Nhân vật đến từ tương lai thế kỷ 22 để giúp đỡ một cậu học sinh hậu đậu', 'Có chiếc túi thần kỳ trước bụng chứa vô số món bảo bối vi diệu', 'Cực kỳ mê bánh rán nhân đậu đỏ nhưng lại sợ chuột chết khiếp'] },
      { name: 'Nobita Nobi', aliases: ['Nobita'], facts: ['Cậu học sinh tiểu học đeo kính tròn, hậu đậu và thường xuyên nhận điểm 0', 'Sở hữu hai tài năng cực đỉnh là bắn súng bách phát bách trúng và ngủ trong 3 giây', 'Hễ bị bạn bè bắt nạt là chạy về nhà khóc lóc cầu cứu người bạn màu xanh'] },
      { name: 'Jaian', aliases: ['Chaien', 'Takeshi Goda'], facts: ['Cậu bé to con nóng tính, hay bắt nạt bạn bè cùng khu phố nhưng rất sợ mẹ', 'Đam mê ca hát mãnh liệt nhưng giọng hát có sức công phá như vũ khí hủy diệt', 'Trong các chuyến phiêu lưu dài tập lại cực kỳ nghĩa khí và sẵn sàng xả thân vì bạn'] },
      { name: 'Conan Edogawa', aliases: ['Conan', 'Shinichi Kudo'], facts: ['Thám tử trung học thiên tài bị teo nhỏ thành học sinh tiểu học do uống thuốc độc', 'Đeo cặp kính định vị, đồng hồ bắn kim gây mê và dùng nơ đổi giọng để phá án', 'Nổi tiếng với lời nguyền đi du lịch đến đâu là chỗ đó xảy ra án mạng'] },
      { name: 'Kaito Kid', aliases: ['Kid', 'Kaito Kuroba'], facts: ['Siêu trộm lịch lãm mặc bộ vest trắng, áo choàng bay và đội mũ chóp cao', 'Luôn gửi thư báo trước cho cảnh sát trước khi đến đánh cắp những viên đá quý đắt giá', 'Bậc thầy ảo thuật, cải trang và có gương mặt giống hệt nhân vật chính của bộ truyện'] },
      { name: 'Ran Mori', aliases: ['Ran'], facts: ['Nữ sinh trung học dịu dàng, chung thủy chờ đợi cậu bạn thanh mai trúc mã trở về', 'Cao thủ võ thuật Karate có cú đá mạnh đến mức đập vỡ cả cột bê tông', 'Gây ấn tượng mạnh với lọn tóc nhọn dựng đứng đặc trưng trên đỉnh đầu'] },
      { name: 'Shinnosuke Nohara', aliases: ['Shin', 'Cau be but chi', 'Shin chan'], facts: ['Cậu bé 5 tuổi tinh nghịch sống tại Nhật Bản với cặp lông mày rậm đặc trưng', 'Cực kỳ thích chọc ghẹo các chị gái xinh đẹp, mê siêu nhân và ghét cay ghét đắng ớt chuông', 'Hay có điệu nhảy khoe mông khiến bố mẹ phải đau đầu suốt ngày'] },
      { name: 'Pikachu', aliases: ['Pika'], facts: ['Linh vật màu vàng có hai chấm đỏ trên má và chiếc đuôi hình tia sét', 'Luôn từ chối chui vào quả cầu thu phục mà thích ngồi trên vai người bạn đồng hành', 'Chiêu thức nổi tiếng nhất là phóng dòng điện hàng trăm nghìn vôn'] },
      { name: 'Saitama', aliases: ['One Punch Man', 'Ao choang hoi'], facts: ['Siêu anh hùng làm việc cho vui, tập luyện gập bụng chạy bộ đến mức rụng sạch tóc', 'Hạ gục hầu hết mọi quái vật cấp thảm họa chỉ bằng đúng một cú đấm', 'Mặc đồ vàng áo choàng trắng và cực kỳ quan tâm các đợt giảm giá siêu thị'] },
      { name: 'Genos', aliases: ['Quy Nguoi May'], facts: ['Cậu thanh niên nửa người nửa máy cực kỳ nghiêm túc, luôn mang sổ tay ghi chép lời thầy', 'Tôn sùng một anh hùng đầu trọc làm sư phụ sau khi chứng kiến sức mạnh vô đối của anh', 'Thường xuyên bị quái vật đánh tan xác thành đống sắt vụn rồi lại được tiến sĩ nâng cấp'] },
      { name: 'Garou', aliases: ['Tho San Anh Hung'], facts: ['Võ sĩ thiên tài từng là học trò xuất sắc nhất của võ đường nhưng lại đứng về phía quái vật', 'Tự xưng là Thợ Săn Anh Hùng, càng bị đánh thương nặng càng tiến hóa mạnh hơn', 'Sở hữu mái tóc dựng nhọn hai bên và kỹ thuật võ thuật phản đòn cực kỳ điêu luyện'] },
      { name: 'Eren Yeager', aliases: ['Eren'], facts: ['Cậu bé lớn lên trong những bức tường cao khổng lồ với khao khát tự do cháy bỏng', 'Có khả năng hóa thân thành người khổng lồ sau khi tự cắn vào tay mình', 'Từ một chàng trai nhiệt huyết bảo vệ nhân loại đã biến thành nhân vật phản diện gây chấn động ở cuối phim'] },
      { name: 'Levi Ackerman', aliases: ['Levi', 'Binh truong Levi'], facts: ['Người lính mạnh nhất nhân loại trong cuộc chiến chống lại các sinh vật khổng lồ', 'Dáng người thấp bé, gương mặt luôn lạnh tanh và cực kỳ ám ảnh sạch sẽ', 'Thuộc Trinh Sát Đoàn và nổi tiếng với kỹ thuật xoay chém tốc độ chóng mặt'] },
      { name: 'Mikasa Ackerman', aliases: ['Mikasa'], facts: ['Nữ chiến binh sở hữu sức mạnh thể chất vượt xa người thường trong quân đội diệt người khổng lồ', 'Luôn quấn chặt chiếc khăn choàng màu đỏ quanh cổ vì đó là kỷ vật quan trọng nhất', 'Sẵn sàng đối đầu với cả thế giới để bảo vệ cậu bạn nuôi lớn cùng mình'] },
      { name: 'Ichigo Kurosaki', aliases: ['Ichigo'], facts: ['Nam sinh cấp 3 tóc cam có khả năng nhìn thấy linh hồn từ khi còn nhỏ', 'Vô tình nhận lấy sức mạnh Tử Thần để bảo vệ gia đình khỏi các ác linh mang mặt nạ trắng', 'Cầm thanh đao đen khổng lồ với tuyệt chiêu phóng sóng năng lượng màu đen đỏ'] },
      { name: 'Sosuke Aizen', aliases: ['Aizen'], facts: ['Một trong những phản diện mưu mô bậc nhất anime, ban đầu đóng vai đội trưởng đeo kính hiền lành', 'Vuốt ngược mái tóc và bẻ gãy kính khi lộ bản chất thật khiến người xem ngỡ ngàng', 'Sở hữu thanh kiếm có khả năng thôi miên hoàn toàn ngũ quan của đối thủ'] },
      { name: 'Gon Freecss', aliases: ['Gon'], facts: ['Cậu bé tóc đen dựng đứng mặc đồ xanh lá lên đường thi tuyển làm Thợ Săn để tìm bố', 'Tính cách ngây thơ, kiên cường và sử dụng chiếc cần câu làm vũ khí lúc đầu hành trình', 'Sở hữu đòn đánh dựa trên trò chơi Oẳn Tù Tì với cú đấm tích tụ năng lượng cực mạnh'] },
      { name: 'Killua Zoldyck', aliases: ['Killua'], facts: ['Cậu bé tóc trắng xuất thân từ gia tộc sát thủ khét tiếng nhất thế giới', 'Cực kỳ thích ăn sô-cô-la, đi ván trượt và có thể chịu đựng mọi loại độc dược lẫn điện giật', 'Chuyển hóa năng lượng của mình thành điện để di chuyển với tốc độ thần tốc'] },
      { name: 'Hisoka Morow', aliases: ['Hisoka'], facts: ['Gã ảo thuật gia lập dị ăn mặc như chú hề với hình giọt nước và ngôi sao vẽ trên mặt', 'Dùng những lá bài sắc như dao và năng lượng dẻo dính như kẹo cao su để chiến đấu', 'Chỉ có hứng thú săn đuổi những đối thủ có tiềm năng phát triển cực mạnh'] },
      { name: 'Rimuru Tempest', aliases: ['Rimuru', 'Slime'], facts: ['Nhân viên văn phòng chuyển sinh sang dị giới trong hình dạng một sinh vật mềm màu xanh', 'Sở hữu kỹ năng nuốt chửng để học chiêu thức và xây dựng cả một quốc gia ma vật hùng mạnh', 'Thường hóa thành dáng người tóc xanh nhạt và kết nghĩa bạn thân với một con rồng bão tố'] },
      { name: 'Diablo', aliases: ['Noir'], facts: ['Ác ma nguyên thủy cực kỳ mạnh mẽ nhưng lại tình nguyện làm quản gia cho một vị chúa tể', 'Mặc bộ vest đen lịch lãm, tóc đen có lọn đỏ vàng và tuyệt đối cuồng tín chủ nhân của mình', 'Rất thích giảng đạo về sự vĩ đại của chủ nhân cho bất kỳ ai dám tỏ thái độ bất kính'] },
      { name: 'Rudeus Greyrat', aliases: ['Rudeus', 'Rudy'], facts: ['Chàng trai chuyển sinh sang thế giới kiếm và phép thuật với ký ức của kiếp trước', 'Bộc lộ thiên tài ma pháp từ khi còn bé xíu, có thể thi triển phép không cần đọc chú', 'Được dạy dỗ bởi nữ pháp sư tóc xanh và về sau có cuộc sống gia đình với ba người vợ'] },
      { name: 'Natsuki Subaru', aliases: ['Subaru'], facts: ['Chàng trai bình thường bị dịch chuyển sang dị giới khi vừa bước ra khỏi cửa hàng tiện lợi', 'Không có siêu sức mạnh chiến đấu mà chỉ sở hữu lời nguyền quay ngược thời gian mỗi khi chết', 'Luôn mặc bộ đồ thể thao quen thuộc và trải qua vô số lần đau đớn để cứu bạn bè'] },
      { name: 'Rem', aliases: ['Rem ReZero'], facts: ['Cô hầu gái tộc quỷ tóc xanh ngắn che một bên mắt làm việc tại một dinh thự quý tộc', 'Chiến đấu cực kỳ dữ dội bằng quả cầu gai xích sắt nhưng lại vô cùng dịu dàng với người mình yêu', 'Từng có câu tỏ tình kinh điển nhưng lại bị nam chính đáp lại bằng một câu nói gây tranh cãi nhất lịch sử anime'] },
      { name: 'Denji', aliases: ['Nguoi Cua', 'Chainsaw Man'], facts: ['Chàng trai nghèo khổ sống cùng chú chó quỷ nhỏ màu cam để trả nợ cho xã hội đen', 'Chỉ cần giật sợi dây trước ngực là đầu và hai tay biến thành những lưỡi cưa máy đẫm máu', 'Ước mơ ban đầu vô cùng giản dị chỉ là được ăn bánh mì phết mứt và có bạn gái'] },
      { name: 'Makima', aliases: ['Makima'], facts: ['Nữ lãnh đạo tóc đỏ cam xinh đẹp, điềm tĩnh nhưng mang khí chất cực kỳ đáng sợ trong cục săn quỷ', 'Sở hữu đôi mắt vàng có nhiều vòng tròn đồng tâm và thao túng người khác bằng lời nói dịu dàng', 'Thực chất là con quỷ đại diện cho nỗi sợ bị kiểm soát và chi phối'] },
      { name: 'Anya Forger', aliases: ['Anya'], facts: ['Cô bé tóc hồng nhỏ nhắn được một điệp viên và một nữ sát thủ nhận làm con nuôi', 'Sở hữu năng lực đọc suy nghĩ của người khác nhưng lại cực kỳ dốt học ở trường', 'Rất mê ăn đậu phộng, thích xem phim hoạt hình điệp viên và có biểu cảm cười nhếch mép thành meme'] },
      { name: 'Light Yagami', aliases: ['Kira', 'Yagami Light'], facts: ['Nam sinh trung học thiên tài có điểm số đứng đầu toàn quốc nhưng cảm thấy thế giới quá nhàm chán', 'Nhặt được một cuốn sổ đen từ trên trời rơi xuống có thể lấy mạng bất kỳ ai bị ghi tên vào', 'Tự xưng là vị thần của thế giới mới và đấu trí căng thẳng với thám tử bí ẩn nhất thế giới'] },
      { name: 'L Lawliet', aliases: ['L', 'Tham tu L'], facts: ['Thám tử bí ẩn số một thế giới với đôi mắt thâm quầng, tóc đen rối bù và luôn đi chân đất', 'Có thói quen ngồi xổm trên ghế, cầm tách trà bằng hai đầu ngón tay và ăn đồ ngọt liên tục', 'Cả thế giới chỉ biết đến anh qua một chữ cái duy nhất hiện trên màn hình máy tính'] },
      { name: 'Asta', aliases: ['Asta'], facts: ['Cậu bé mồ côi sinh ra hoàn toàn không có chút ma lực nào trong thế giới ai cũng dùng phép thuật', 'Bù lại bằng cơ bắp luyện tập điên cuồng và cuốn sách phép thuật 5 lá chứa thanh kiếm chém tan ma pháp', 'Cực kỳ hay la hét ầm ĩ và ước mơ trở thành Ma Pháp Vương'] },
      { name: 'Meliodas', aliases: ['Meliodas', 'Doi truong'], facts: ['Chủ quán rượu nhỏ dáng người như thiếu niên tóc vàng nhưng thực chất đã sống hơn 3000 năm', 'Đội trưởng của nhóm hiệp sĩ huyền thoại mang tên bảy đại tội, đại diện cho Phẫn Nộ', 'Sở hữu chiêu thức phản đòn toàn bộ đòn tấn công phép thuật mạnh gấp đôi lại phía kẻ địch'] },
      { name: 'Yujiro Hanma', aliases: ['Yujiro', 'Sinh vat manh nhat hanh tinh'], facts: ['Người đàn ông được mệnh danh là Sinh vật mạnh nhất hành tinh với cơ lưng nổi hình mặt quỷ', 'Mạnh đến mức các siêu cường quân sự trên thế giới phải ký hiệp ước hòa bình với riêng ông ta', 'Bậc thầy mọi môn võ thuật và từng tay không đấm dừng cả một trận động đất'] }
    ]
  },
  vn_food: {
    topicName: 'Các Món Ăn Nổi Tiếng Việt Nam',
    topicDescription: 'Đủ mọi món nước, món khô, cơm xôi, đặc sản 3 miền và món ăn vặt đường phố quen thuộc của ẩm thực Việt Nam.',
    items: [
      { name: 'Phở bò', aliases: ['Pho', 'Pho bo'], facts: ['Món nước quốc hồn quốc túy của Việt Nam, thường ăn nóng vào buổi sáng', 'Nước dùng ninh từ xương cùng gia vị thơm như hồi, quế, thảo quả và gừng nướng', 'Sợi bánh màu trắng dẹt, ăn kèm hành lá, chanh, ớt và quẩy nóng'] },
      { name: 'Phở gà', aliases: ['Pho ga'], facts: ['Phiên bản nước dùng trong và thanh ngọt hơn so với món nước nổi tiếng nhất Việt Nam', 'Thịt có lớp da vàng óng giòn sần sật, thường ăn kèm lá chanh thái chỉ thơm lừng', 'Rất hay được gọi thêm trứng non hoặc tràng kê béo bùi'] },
      { name: 'Phở cuốn', aliases: ['Pho cuon'], facts: ['Đặc sản nổi tiếng quanh khu vực hồ Trúc Bạch ở Hà Nội', 'Dùng lá bánh trắng mềm nguyên bản chưa thái sợi để cuộn thịt bò xào và rau thơm', 'Chấm vào bát nước mắm chua ngọt có đu đủ xanh thái mỏng'] },
      { name: 'Bún chả', aliases: ['Bun cha', 'Bun cha Ha Noi'], facts: ['Đặc sản trứ danh của Hà Nội, từng được cựu Tổng thống Mỹ Obama ngồi ăn ở quán bình dân', 'Thịt nướng trên than hoa thơm lừng thả vào bát nước chấm ấm chua ngọt có dưa góp', 'Ăn kèm bún lá, rau sống tươi và rất hợp khi gọi thêm nem cua bể'] },
      { name: 'Bún bò Huế', aliases: ['Bun bo Hue', 'Bun bo'], facts: ['Món nước đậm đà cay nồng xuất xứ từ vùng đất Cố đô miền Trung', 'Nước dùng nổi bật với mùi sả đập dập và mắm ruốc, dùng loại sợi to tròn', 'Thường có thịt chân giò, tiết luộc, chả cua và ăn kèm hoa chuối thái sợi'] },
      { name: 'Bún đậu mắm tôm', aliases: ['Bun dau mam tom', 'Bun dau'], facts: ['Món ăn dân dã miền Bắc bày đầy đặn trên một chiếc mẹt tre lót lá chuối', 'Gồm bún lá cắt miếng, đậu rán vàng giòn, chả cốm, thịt chân giò luộc và nem rán', 'Linh hồn nằm ở bát nước chấm màu tím đánh sủi bọt với quất, đường và ớt tươi'] },
      { name: 'Bún riêu cua', aliases: ['Bun rieu', 'Bun rieu cua'], facts: ['Món nước dân dã có vị chua thanh tự nhiên nhờ giấm bỗng và cà chua chưng', 'Phần nổi bật trên mặt bát là lớp gạch đồng màu vàng cam béo ngậy thơm lừng', 'Thường ăn kèm đậu rán, giò tai, thịt bò chần và rau sống thái nhỏ'] },
      { name: 'Bún thang', aliases: ['Bun thang'], facts: ['Món nước cầu kỳ bậc nhất của người Hà Nội xưa, từng cần tới hơn 20 nguyên liệu', 'Trên mặt bát xếp đẹp như bức tranh với trứng tráng thái chỉ, giò lụa, thịt gà xé và củ cải khô', 'Nước dùng cực trong, ngọt thanh và thường thêm chút mắm tôm cùng tinh dầu cà cuống'] },
      { name: 'Bún cá', aliases: ['Bun ca'], facts: ['Món nước thanh mát phổ biến từ Hải Phòng, Hà Nội đến các tỉnh ven biển', 'Nguyên liệu chính được lọc xương, tẩm bột chiên vàng giòn rụm hoặc hấp mềm', 'Nước dùng chua nhẹ nấu với cà chua, thì là, hành hoa và hay ăn kèm rau cần hoặc dọc mùng'] },
      { name: 'Bún mọc', aliases: ['Bun moc'], facts: ['Món nước nhẹ bụng rất được chuộng ăn sáng ở miền Bắc', 'Điểm nhấn là những viên giò sống trộn mộc nhĩ nấm hương vo tròn thả chín trong nồi nước dùng', 'Thường nấu cùng măng khô hoặc sườn non và ăn kèm dọc mùng giòn sần sật'] },
      { name: 'Bún thịt nướng', aliases: ['Bun thit nuong'], facts: ['Món trộn không chan nước dùng rất phổ biến ở miền Nam và miền Trung', 'Trong tô gồm sợi trắng tươi, thịt heo ướp sả nướng cháy cạnh, chả giò chiên và đồ chua', 'Rưới mỡ hành, rắc đậu phộng rang và chan nước mắm chua ngọt trộn đều lên ăn'] },
      { name: 'Bún mắm', aliases: ['Bun mam'], facts: ['Món nước mang hương vị cực kỳ nồng đậm đặc trưng của vùng sông nước miền Tây Nam Bộ', 'Nước lèo nấu từ các loại cá lên men đặc trưng vùng Tây Nam Bộ nên mùi rất mạnh', 'Topping đầy ắp tôm, mực, heo quay giòn bì, cà tím và ăn kèm bông súng, rau đắng'] },
      { name: 'Mì Quảng', aliases: ['Mi Quang'], facts: ['Đặc sản nức tiếng của xứ Quảng miền Trung, không chan đầy nước mà chỉ xăm xắp dưới đáy tô', 'Sợi mì bản to, dày, màu trắng hoặc vàng nghệ ăn kèm thịt gà, tôm, trứng cút', 'Bắt buộc phải có bánh tráng mè nướng bẻ vụn, đậu phộng rang và rau sống tươi'] },
      { name: 'Cao lầu', aliases: ['Cao lau', 'Cao lau Hoi An'], facts: ['Món đặc sản gắn liền với phố cổ Hội An, khó tìm thấy đúng vị ở nơi khác', 'Sợi mì màu vàng nâu dai giòn đặc biệt tương truyền phải ngâm nước tro củi và nước giếng cổ', 'Ăn kèm thịt xá xíu, da heo chiên giòn vuông nhỏ và chan rất ít nước sốt đậm đà'] },
      { name: 'Hủ tiếu Nam Vang', aliases: ['Hu tieu', 'Hu tieu Nam Vang'], facts: ['Món ăn sáng cực kỳ quen thuộc của người dân Sài Gòn và Nam Bộ, có thể ăn nước hoặc ăn khô', 'Sợi nhỏ hơi dai trong, nước dùng ninh từ xương heo và tôm khô có vị ngọt dịu', 'Đầy đặn với thịt băm, tôm luộc, gan tim heo, trứng cút và không thể thiếu hành phi, cần tây'] },
      { name: 'Bánh đa cua Hải Phòng', aliases: ['Banh da cua'], facts: ['Món ăn biểu tượng của thành phố hoa phượng đỏ', 'Dùng loại sợi bản dẹt có màu nâu sẫm đặc trưng ăn rất dai bùi', 'Nước dùng nấu từ cua đồng ăn kèm chả lá lốt, tôm, bề bề và rau muống chần'] },
      { name: 'Bánh canh cua', aliases: ['Banh canh', 'Banh canh cua'], facts: ['Món nước có phần nước dùng sánh sệt đặc trưng màu cam đỏ bắt mắt rất nổi tiếng ở Sài Gòn', 'Sợi to tròn, trắng trong và mềm trơn làm từ bột gạo pha bột năng', 'Thường có thịt cua xé, chả cua, trứng cút, huyết heo và chấm kèm muối ớt xanh'] },
      { name: 'Miến lươn', aliases: ['Mien luon'], facts: ['Món ăn bổ dưỡng nổi tiếng ở Hà Nội và xứ Nghệ, có thể ăn kiểu trộn khô hoặc chan nước', 'Sợi trong suốt làm từ củ dong riềng ăn dai mềm', 'Nguyên liệu chính là loài cá da trơn đồng quê được chiên giòn rụm hoặc xào mềm đậm đà'] },
      { name: 'Bánh mì', aliases: ['Banh mi', 'Banh mi Viet Nam'], facts: ['Món ăn đường phố Việt Nam nổi tiếng toàn cầu, được đưa thẳng vào từ điển Oxford', 'Vỏ nướng giòn rụm, bên trong kẹp pate, thịt nguội, chả lụa, đồ chua và rau mùi', 'Cực kỳ tiện lợi để cầm tay ăn sáng hoặc ăn lót dạ mọi lúc mọi nơi'] },
      { name: 'Cơm tấm', aliases: ['Com tam', 'Com tam suon bi cha'], facts: ['Món ăn bình dân biểu tượng của Sài Gòn nấu từ những hạt gạo bị vỡ nhỏ', 'Đĩa đầy đủ thường có miếng sườn nướng than, bì sợi thính, chả trứng hấp và trứng ốp la', 'Không thể thiếu mỡ hành bóng bẩy, đồ chua và chén nước mắm pha sánh ngọt'] },
      { name: 'Cơm rang dưa bò', aliases: ['Com rang dua bo', 'Com chien dua bo'], facts: ['Món ăn quốc dân trong các quán ăn đêm và quán cơm bình dân miền Bắc', 'Hạt gạo đảo săn vàng óng với trứng, ăn cùng thịt bò xào cải muối chua giòn', 'Thường kèm thêm bát nước dùng nóng có hành hoa và chút dưa góp cho đỡ ngấy'] },
      { name: 'Cơm gà Hội An', aliases: ['Com ga', 'Com ga Hoi An'], facts: ['Đặc sản nổi tiếng miền Trung với phần hạt có màu vàng ươm béo ngậy từ nước luộc và nghệ', 'Thịt gà ta xé phay bóp hành tây, rau răm và tiêu chanh thơm nức', 'Ăn kèm gỏi đu đủ cà rốt, tương ớt đặc trưng và chén súp lòng mề nóng'] },
      { name: 'Cơm hến', aliases: ['Com hen'], facts: ['Món ăn dân dã giá rẻ nhưng có tới hơn chục loại nguyên liệu trứ danh của xứ Huế', 'Dùng gạo nấu để nguội trộn cùng loài nhuyễn thể nước ngọt nhỏ xíu xào đậm vị', 'Nổi bật với vị cay xè của ớt chưng, tóp mỡ giòn, đậu phộng rang, mắm ruốc và bát nước luộc nóng'] },
      { name: 'Cơm lam', aliases: ['Com lam'], facts: ['Món ăn đặc trưng của đồng bào vùng núi Tây Bắc và Tây Nguyên', 'Gạo nếp ngâm rồi nhồi vào bên trong ống tre hoặc ống nứa tươi nướng chín trên bếp lửa', 'Khi ăn phải chẻ bỏ lớp vỏ cháy bên ngoài, chấm cùng muối vừng hoặc ăn với gà nướng'] },
      { name: 'Xôi xéo', aliases: ['Xoi xeo'], facts: ['Món ăn sáng bình dân quen thuộc của người Hà Nội, thường gói trong lá chuối hoặc lá sen', 'Gạo nếp đồ với nghệ tạo màu vàng tươi, bên trên thái lát mỏng một khối đậu xanh đồ mịn', 'Rưới đẫm mỡ gà bóng nhẫy và phủ ngập hành phi vàng giòn rụm'] },
      { name: 'Xôi gấc', aliases: ['Xoi gac'], facts: ['Món ăn có màu đỏ cam rực rỡ tượng trưng cho sự may mắn trong ngày Tết và đám cưới', 'Gạo nếp trộn với thịt một loại quả có gai vỏ đỏ trước khi đem đồ chín', 'Vị dẻo ngọt nhẹ, thường rắc thêm dừa nạo sợi hoặc ăn kèm giò lụa'] },
      { name: 'Cháo lòng', aliases: ['Chao long'], facts: ['Món ăn nóng hổi dân dã cực hợp ăn vào sáng sớm hoặc những ngày trời se lạnh', 'Nấu từ gạo rang và nước luộc nội tạng nên có màu hơi sẫm cùng vị béo ngọt đặc trưng', 'Ăn kèm dồi nướng hoặc luộc, gan, tim, tiết, quẩy giòn và thật nhiều hành lá, tiêu bắc'] },
      { name: 'Cháo sườn', aliases: ['Chao suon'], facts: ['Món ăn chiều ấm bụng cực kỳ được lòng học sinh, sinh viên và trẻ nhỏ ở Hà Nội', 'Không nấu từ hạt gạo nguyên mà xay mịn thành bột rồi quấy sánh mượt trong nước ninh xương', 'Thường rắc đầy ruốc bông, bẻ quẩy giòn vào trộn cùng và thêm chút bột ớt cay'] },
      { name: 'Bánh chưng', aliases: ['Banh chung'], facts: ['Món truyền thống hình vuông không thể thiếu trên mâm cỗ Tết cổ truyền miền Bắc', 'Gói bằng lá dong xanh bên ngoài, bên trong là gạo nếp, đỗ xanh và thịt ba chỉ ướp tiêu', 'Gắn liền với sự tích hoàng tử Lang Liêu thời vua Hùng'] },
      { name: 'Bánh tét', aliases: ['Banh tet'], facts: ['Món bánh truyền thống ngày Tết đặc trưng của miền Trung và miền Nam', 'Gói bằng lá chuối thành đòn hình trụ tròn dài, khi ăn dùng chính dây lạt cắt từng khoanh', 'Ngoài nhân đậu xanh thịt mỡ còn có phiên bản nhân chuối ngọt đỏ au rất lạ miệng'] },
      { name: 'Bánh xèo', aliases: ['Banh xeo'], facts: ['Tên gọi bắt nguồn từ âm thanh vui tai phát ra khi đổ bột vào chảo dầu nóng', 'Lớp vỏ màu vàng ươm giòn rụm nhờ bột nghệ, bên trong có nhân tôm, thịt và giá đỗ', 'Thường dùng rau cải xanh hoặc bánh tráng cuốn lại chấm nước mắm chua ngọt'] },
      { name: 'Bánh khọt', aliases: ['Banh khot'], facts: ['Đặc sản nức tiếng của vùng biển Vũng Tàu và miền Nam, hình dáng tròn nhỏ vừa một miếng ăn', 'Đổ bột gạo pha nước cốt dừa vào từng ô khuôn nhỏ bằng đất nung hoặc gang cho giòn đáy', 'Chính giữa đặt một con tôm tươi đỏ au, rắc mỡ hành và bột tôm cháy lên trên'] },
      { name: 'Bánh cuốn', aliases: ['Banh cuon', 'Banh uot'], facts: ['Món ăn sáng mềm mượt làm từ bột gạo tráng cực mỏng trên mặt vải căng nồi hơi nước', 'Bên trong thường cuộn nhân thịt băm mộc nhĩ, rắc hành phi vàng rụm lên trên', 'Ăn kèm chả quế hoặc chả lụa cùng bát nước mắm pha ấm'] },
      { name: 'Bánh bột lọc', aliases: ['Banh bot loc'], facts: ['Món bánh đặc sản xứ Huế nhỏ xinh có lớp vỏ dai dẻo trong suốt nhìn thấu nhân bên trong', 'Bên trong nổi bật với con tôm rim đỏ au và miếng thịt ba chỉ mặn ngọt', 'Có thể gói lá chuối hấp hoặc luộc trần, chấm cùng nước mắm ngọt thật cay'] },
      { name: 'Bánh bèo', aliases: ['Banh beo'], facts: ['Món ăn vặt dân dã rất nổi tiếng ở miền Trung, thường được đổ trong từng chiếc chén nhỏ xíu', 'Làm từ bột gạo hấp mềm trắng muốt, ăn hết một lúc có thể xếp chồng hàng chục cái chén', 'Phía trên rắc đầy tôm chấy màu cam, tóp mỡ giòn hoặc da heo chiên và chan nước mắm ngọt'] },
      { name: 'Bánh giò', aliases: ['Banh gio'], facts: ['Món ăn chiều nóng hổi bọc trong lá chuối xanh, tạo hình giống kim tự tháp úp ngược', 'Vỏ làm từ bột gạo tẻ nấu dẻo mịn mềm tan trong miệng, nhân thịt băm mộc nhĩ trứng cút', 'Ở Hà Nội hay ăn kèm giò lụa, chả cốm, nem chua và tương ớt cùng dưa góp'] },
      { name: 'Bánh gối', aliases: ['Banh goi', 'Banh xep'], facts: ['Món ăn vặt chiên giòn cực hot vào mùa đông ở Hà Nội, hình bán nguyệt có viền xếp ly đẹp mắt', 'Lớp vỏ bột mì rán phồng vàng rụm, bên trong đầy nhân thịt băm, miến, mộc nhĩ và lạp xưởng', 'Cắt miếng vừa ăn rồi chấm nước mắm chua ngọt có đu đủ cà rốt và rau sống'] },
      { name: 'Bánh bao', aliases: ['Banh bao'], facts: ['Món ăn sáng tiện lợi màu trắng tròn mềm xốp được làm chín bằng cách hấp hơi', 'Phiên bản phổ biến nhất tại Việt Nam có nhân thịt băm, miến, mộc nhĩ và trứng cút hoặc trứng muối', 'Hay được đặt giữ nóng trong tủ kính tại các tiệm ven đường hoặc cửa hàng tiện lợi'] },
      { name: 'Bánh trôi nước', aliases: ['Banh troi', 'Banh troi nuoc', 'Che troi nuoc'], facts: ['Món ăn truyền thống gắn liền với ngày Tết Hàn Thực mùng 3 tháng 3 âm lịch', 'Vỏ làm từ bột nếp nặn thành viên tròn trắng muốt, luộc nổi lên là chín', 'Bên trong bọc viên đường phên nâu hoặc nhân đậu xanh ngọt bùi, rắc vừng rang lên trên'] },
      { name: 'Bánh tráng trộn', aliases: ['Banh trang tron'], facts: ['Món ăn vặt đường phố quốc dân cực kỳ được học sinh, sinh viên trên cả nước yêu thích', 'Trộn các sợi bột gạo dẻo cùng khô bò, trứng cút, xoài xanh bào sợi, đậu phộng và rau răm', 'Nổi bật với vị chua cay mặn ngọt nhờ muối tôm Tây Ninh, sa tế và nước quất'] },
      { name: 'Bánh tráng nướng', aliases: ['Banh trang nuong', 'Pizza Viet Nam'], facts: ['Món ăn vặt nóng hổi giòn tan nổi tiếng bậc nhất tại chợ đêm Đà Lạt', 'Được du khách nước ngoài ví von là phiên bản Pizza của Việt Nam', 'Nướng trực tiếp trên than hồng với trứng cút, hành lá, thịt băm, khô bò và rưới tương ớt sốt béo'] },
      { name: 'Gỏi cuốn', aliases: ['Goi cuon', 'Nem cuon'], facts: ['Món ăn thanh mát không dùng dầu mỡ chiên rán, rất hay xuất hiện trong thực đơn giảm cân', 'Lớp vỏ mỏng trong suốt cuốn chặt tôm luộc, thịt ba chỉ, bún tươi, xà lách và lá hẹ', 'Thường chấm cùng tương đậu phộng béo ngậy hoặc nước mắm chua ngọt'] },
      { name: 'Nem rán', aliases: ['Nem ran', 'Cha gio'], facts: ['Món chiên vàng giòn rụm gần như không bao giờ vắng mặt trong mâm cỗ truyền thống Việt Nam', 'Gói bằng bánh đa nem cuộn nhân thịt băm, miến, mộc nhĩ, nấm hương, cà rốt và trứng gà', 'Miền Bắc và miền Nam gọi món này bằng hai cái tên hoàn toàn khác nhau'] },
      { name: 'Nem chua rán', aliases: ['Nem chua ran'], facts: ['Món ăn vặt vỉa hè huyền thoại gắn liền với các quán trà chanh tại Hà Nội', 'Làm từ thịt heo xay trộn bì thái sợi, tẩm bột chiên xù rồi chiên vàng giòn bên ngoài dẻo bên trong', 'Chấm tương ớt cay và hay ăn kèm củ đậu hoặc xoài xanh thái miếng cho đỡ ngấy'] },
      { name: 'Nem nướng Nha Trang', aliases: ['Nem nuong', 'Nem nuong Nha Trang'], facts: ['Đặc sản nổi tiếng miền biển Khánh Hòa nhưng nay phủ sóng khắp cả nước', 'Thịt xay quết dẻo nướng thơm trên than hoa ăn kèm bánh tráng chiên giòn, bún và rau sống', 'Điểm ăn tiền nhất là bát nước chấm màu vàng cam sánh đặc nóng hổi nấu từ gạo nếp và thịt băm'] },
      { name: 'Chả cá Lã Vọng', aliases: ['Cha ca La Vong', 'Cha ca Ha Noi'], facts: ['Món đặc sản lâu đời bậc nhất của Hà Nội đến mức có hẳn một con phố cổ mang tên món ăn này', 'Cá lăng tẩm ướp nghệ và mẻ nướng trước rồi mới mang ra bàn đảo nóng trên chảo mỡ xèo xèo', 'Bắt buộc phải đảo cùng thật nhiều thì là, hành hoa rồi ăn với bún, lạc rang và mắm tôm'] },
      { name: 'Bò lá lốt', aliases: ['Bo la lot', 'Bo cuon la lot'], facts: ['Món nướng vỉa hè tỏa khói thơm nức mũi cả một góc phố mỗi buổi chiều tối', 'Thịt băm tẩm ướp sả, ngũ vị hương rồi gói gọn trong từng chiếc lá xanh có mùi thơm nồng', 'Khi nướng chín tỏa mùi đặc trưng, thường ăn kèm bún, bánh hỏi, đồ chua và chấm mắm nêm'] },
      { name: 'Bò né', aliases: ['Bo ne'], facts: ['Món ăn sáng hoặc tối nóng hổi phục vụ ngay trên chiếc chảo gang hình con vật đang xèo xèo khói', 'Tên gọi vui tai xuất phát từ việc thực khách hay phải nghiêng người tránh dầu mỡ bắn ra lúc mới bưng lên', 'Trên chảo có thịt bít tết mềm, trứng ốp la, pate, xúc xích và chấm cùng bánh mì giòn'] },
      { name: 'Thịt kho tàu', aliases: ['Thit kho tau', 'Thit kho trung', 'Thit kho hot vit'], facts: ['Món mặn đậm đà truyền thống rất quen thuộc trong bữa cơm gia đình và mâm cỗ Tết miền Nam', 'Thịt ba chỉ cắt miếng vuông lớn ninh mềm nhừ với nước dừa tươi lên màu nâu cánh gián đẹp mắt', 'Không thể thiếu những quả trứng vịt luộc bóc vỏ kho chung thấm đẫm gia vị'] },
      { name: 'Cá kho tộ', aliases: ['Ca kho to'], facts: ['Món ăn đưa cơm kinh điển của mâm cơm gia đình miền Nam và miền Tây', 'Nấu trong chiếc nồi đất nhỏ giúp giữ nhiệt lâu và làm nước sốt kẹo sánh đậm đà', 'Thường dùng cá lóc hoặc cá basa cắt khúc, kho cùng nước màu, tiêu sọ, ớt và tóp mỡ'] },
      { name: 'Canh chua cá lóc', aliases: ['Canh chua', 'Canh chua ca loc'], facts: ['Món canh giải nhiệt thanh mát cực kỳ nổi tiếng của ẩm thực Nam Bộ', 'Vị chua ngọt hài hòa nấu từ me chín, dứa (thơm), cà chua, đậu bắp, giá đỗ và bạc hà', 'Khi múc ra tô luôn rắc thêm ngò om, ngò gai thơm nồng và vài lát ớt đỏ'] },
      { name: 'Trứng vịt lộn', aliases: ['Trung vit lon', 'Hot vit lon'], facts: ['Món ăn bổ dưỡng bình dân nhưng thường khiến nhiều du khách nước ngoài giật mình e ngại', 'Thường luộc chín rồi đặt vào chén nhỏ, đập vỏ húp phần nước ngọt bên trong trước', 'Bắt buộc phải ăn kèm rau răm, gừng tươi thái sợi và muối tiêu chanh tắc'] },
      { name: 'Chân gà sả tắc', aliases: ['Chan ga sa tac'], facts: ['Món ăn vặt và mồi nhậu gây nghiện cực hot với giới trẻ Việt Nam những năm gần đây', 'Nguyên liệu luộc chín rồi ngâm nước đá cho giòn sần sật, sau đó trộn nước mắm chua ngọt', 'Ngập tràn mùi thơm tươi mát của sả thái lát, lá chanh, ớt cay và những lát quất xanh'] },
      { name: 'Chè bưởi', aliases: ['Che buoi'], facts: ['Món tráng miệng ngọt mát nổi tiếng có xuất xứ từ miền Tây Nam Bộ', 'Điểm đặc biệt nhất là phần cùi trắng của một loại trái cây được sơ chế khéo để ăn giòn sần sật không hề đắng', 'Nấu sánh cùng đậu xanh bùi bùi và chan lớp nước cốt dừa béo ngậy lên trên'] },
      { name: 'Tào phớ', aliases: ['Tao pho', 'Tau hu', 'Tau hu nuoc duong'], facts: ['Món ăn vặt giải nhiệt mùa hè gắn liền với tiếng rao hàng rong khắp các con ngõ', 'Làm từ đậu nành đông mềm trắng mịn như mây, múc từng lát mỏng vào bát bằng miếng vỏ trai hoặc thìa dẹt', 'Chan nước đường hoa nhài hoặc nước đường gừng ấm, ngày nay hay thêm trân châu và thạch đen'] }
    ]
  },
  car_brands: {
    topicName: 'Các Hãng Xe Hơi Nổi Tiếng Thế Giới',
    topicDescription: 'Thương hiệu ô tô từ phổ thông, xe điện cho đến xe sang và siêu xe thể thao.',
    items: [
      { name: 'VinFast', aliases: ['Vin Fast'], facts: ['Hãng xe điện Việt Nam thuộc tập đoàn Vingroup', 'Nổi tiếng với các dòng VF3, VF5, VF8, VF9', 'Có nhà máy sản xuất lớn tại Hải Phòng'] },
      { name: 'Toyota', aliases: ['Toyota Motor'], facts: ['Hãng xe lớn nhất Nhật Bản, nổi tiếng bền bỉ và giữ giá', 'Các mẫu xe quen thuộc: Vios, Camry, Fortuner, Innova', 'Sở hữu thương hiệu xe sang Lexus'] },
      { name: 'Mercedes-Benz', aliases: ['Mercedes', 'Mec', 'Merc'], facts: ['Hãng xe sang lâu đời của Đức với logo ngôi sao 3 cánh', 'Nổi bật với dòng C-Class, E-Class, S-Class và G63', 'Rất được ưa chuộng bởi doanh nhân và nghệ sĩ'] },
      { name: 'BMW', aliases: ['Bim', 'Bayerische Motoren Werke'], facts: ['Hãng xe sang Đức nổi tiếng cảm giác lái thể thao', 'Đặc trưng với lưới tản nhiệt hình quả thận kép phía trước', 'Logo chia 4 ô xanh trắng mô phỏng màu cờ xứ Bavaria'] },
      { name: 'Ferrari', aliases: ['Ngua chom'], facts: ['Hãng siêu xe huyền thoại của Ý với logo chú ngựa chồm', 'Gắn liền với sắc đỏ đặc trưng và đội đua F1 lâu đời', 'Quy định bán xe cực kỳ khắt khe cho khách hàng'] },
      { name: 'Lamborghini', aliases: ['Lambo', 'Bo tot'], facts: ['Hãng siêu xe thể thao nước Ý với logo bò tót màu vàng', 'Nổi tiếng với cửa cắt kéo và thiết kế góc cạnh sắc bén', 'Các dòng xe biểu tượng: Aventador, Huracan, Urus'] },
      { name: 'Tesla', aliases: ['Tesla Motors'], facts: ['Hãng xe điện hàng đầu của Mỹ do Elon Musk dẫn dắt', 'Nổi tiếng với công nghệ tự lái và mẫu bán tải Cybertruck', 'Dẫn đầu làn sóng ô tô điện toàn cầu'] },
      { name: 'Hyundai', aliases: ['Huyndai'], facts: ['Hãng xe hàng đầu Hàn Quốc với logo chữ H nghiêng', 'Rất phổ biến tại Việt Nam với Accent, Tucson, SantaFe', 'Cùng tập đoàn mẹ với thương hiệu KIA'] },
      { name: 'Porsche', aliases: ['Porche'], facts: ['Hãng xe thể thao hạng sang của Đức nổi tiếng với dòng 911', 'Còn rất thành công với các mẫu SUV như Macan, Cayenne', 'Thiết kế đèn pha tròn đặc trưng dễ nhận diện'] },
      { name: 'Ford', aliases: ['Ford Motor'], facts: ['Hãng xe lâu đời của Mỹ do Henry Ford sáng lập', 'Nổi tiếng tại Việt Nam với vua bán tải Ranger và Everest', 'Sở hữu dòng xe cơ bắp huyền thoại Mustang'] }
    ]
  },
  history: {
    topicName: 'Nhân Vật Lịch Sử Việt Nam & Thế Giới',
    topicDescription: 'Anh hùng dân tộc, danh tướng, hoàng đế và các nhà khoa học lừng danh lịch sử.',
    items: [
      { name: 'Trần Hưng Đạo', aliases: ['Tran Quoc Tuan', 'Hung Dao Vuong'], facts: ['Danh tướng kiệt xuất thời nhà Trần Việt Nam', '3 lần lãnh đạo đại phá quân Nguyên - Mông và chiến thắng Bạch Đằng', 'Tác giả bài Hịch Tướng Sĩ bất hủ'] },
      { name: 'Nguyễn Huệ', aliases: ['Quang Trung', 'Vua Quang Trung'], facts: ['Anh hùng áo vải Tây Sơn, vị hoàng đế bách chiến bách thắng', 'Chỉ huy trận Ngọc Hồi - Đống Đa đại phá quân Thanh Tết Kỷ Dậu 1789', 'Nổi tiếng với nghệ thuật hành quân thần tốc'] },
      { name: 'Albert Einstein', aliases: ['Einstein'], facts: ['Nhà vật lý lý thuyết thiên tài gốc Đức', 'Cha đẻ Thuyết Tương Đối và công thức E = mc^2', 'Nổi tiếng với mái tóc bạc bù xù và bức ảnh thè lưỡi'] },
      { name: 'Napoleon Bonaparte', aliases: ['Napoleon'], facts: ['Hoàng đế và nhà quân sự kiệt xuất của nước Pháp', 'Gắn liền với trận thua định mệnh tại Waterloo', 'Thường được nhớ đến với chiếc mũ hai sừng đặc trưng'] },
      { name: 'Võ Nguyên Giáp', aliases: ['Dai tuong Vo Nguyen Giap', 'Bac Giap'], facts: ['Vị Đại tướng đầu tiên, Tổng Tư lệnh Quân đội Nhân dân Việt Nam', 'Người chỉ huy làm nên chiến thắng Điện Biên Phủ 1954 lừng lẫy năm châu', 'Được thế giới xếp vào nhóm các danh tướng vĩ đại nhất lịch sử'] },
      { name: 'Leonardo da Vinci', aliases: ['Da Vinci'], facts: ['Thiên tài toàn năng thời Phục Hưng người Ý', 'Tác giả bức họa nàng Mona Lisa và Bữa ăn tối cuối cùng', 'Vừa là họa sĩ, nhà điêu khắc vừa là nhà phát minh xuất chúng'] },
      { name: 'Gia Cát Lượng', aliases: ['Khong Minh', 'Gia Cat Khong Minh'], facts: ['Quân sư kiệt xuất thời Tam Quốc phò tá Lưu Bị nước Thục Hán', 'Gắn liền với chiếc quạt lông vũ và điển tích Ba lần đến lều cỏ', 'Biểu tượng của trí tuệ mưu lược trong văn hóa Á Đông'] },
      { name: 'Thomas Edison', aliases: ['Edison'], facts: ['Nhà phát minh vĩ đại người Mỹ sở hữu hơn 1.000 bằng sáng chế', 'Gắn liền với việc thương mại hóa bóng đèn sợi đốt và máy hát', 'Từng có cuộc chiến dòng điện nổi tiếng với Nikola Tesla'] }
    ]
  },
  anime_game: {
    topicName: 'Siêu Anh Hùng & Nhân Vật Game',
    topicDescription: 'Những nhân vật hư cấu cực kỳ nổi tiếng trong vũ trụ Marvel/DC và các tựa Game đình đám.',
    items: [
      { name: 'Iron Man', aliases: ['Tony Stark', 'Nguoi Sat'], facts: ['Tỷ phú thiên tài mặc bộ giáp công nghệ cao của vũ trụ Marvel', 'Thành viên nòng cốt của biệt đội siêu anh hùng Avengers', 'Nổi tiếng với câu nói I am Iron Man'] },
      { name: 'Batman', aliases: ['Bruce Wayne', 'Nguoi Doi'], facts: ['Siêu anh hùng không có siêu năng lực của vũ trụ DC tại thành phố Gotham', 'Ban ngày là tỷ phú, ban đêm mặc giáp dơi dùng trí tuệ và công nghệ diệt tội phạm', 'Kẻ thù truyền kiếp nổi tiếng nhất là Joker'] },
      { name: 'Spider-Man', aliases: ['Peter Parker', 'Nguoi Nhen'], facts: ['Siêu anh hùng trẻ tuổi bị nhện phóng xạ cắn có khả năng bắn tơ đu dây', 'Thường xuyên bảo vệ thành phố New York với tính cách vui vẻ hay nói nhiều', 'Gắn liền với câu nói nổi tiếng Sức mạnh càng lớn trách nhiệm càng cao'] },
      { name: 'Kratos', aliases: ['Chien Than'], facts: ['Chiến binh Sparta đầu trọc có vết xăm đỏ chạy dài trên thân thể và khuôn mặt', 'Sở hữu cặp song đao buộc dây xích rực lửa, từng đối đầu với các vị thần Hy Lạp và Bắc Âu', 'Nhân vật chính huyền thoại của dòng game hành động God of War'] },
      { name: 'Mario', aliases: ['Super Mario'], facts: ['Chàng thợ sửa ống nước ria mép mặc áo đỏ quần yếm xanh mang mũ chữ M', 'Hành trình quen thuộc là nhảy đạp nấm, ăn xu vàng và giải cứu công chúa', 'Nhân vật biểu tượng nổi tiếng nhất lịch sử hãng game Nintendo'] },
      { name: 'Yasuo', aliases: ['Hasagi', 'Dang'], facts: ['Kiếm sĩ điều khiển gió bị gán tội phản bội sư phụ trong tựa game Liên Minh Huyền Thoại', 'Nổi tiếng với câu hô Hasagi và bức tường gió chặn mọi đòn đánh tầm xa', 'Thường xuyên được cộng đồng game thủ Việt nhắc tới với danh xưng 0/10/0'] }
    ]
  }
};

function getLocalDeckForTopic(topicPref) {
  if (FALLBACK_DECKS[topicPref]) return FALLBACK_DECKS[topicPref];
  const deckKeys = Object.keys(FALLBACK_DECKS);
  if (topicPref === 'hot_drama') {
    return FALLBACK_DECKS[Math.random() < 0.7 ? 'vn_showbiz' : 'global_star'];
  }
  const randomKey = deckKeys[Math.floor(Math.random() * deckKeys.length)];
  return FALLBACK_DECKS[randomKey];
}
// ================= HÀM QUẢN TRÒ (DÙNG API CŨ) =================
async function generateRoundWithGameMaster(topicPref = 'random', roomUsed = [], customTopic = '', customTopicNote = '') {
  const cleanCustomTopic = String(customTopic || '').trim().slice(0, 80);
  const cleanCustomNote = String(customTopicNote || '').trim().slice(0, 180);
  const isCustom = topicPref === 'custom' && cleanCustomTopic.length >= 2;

  const storageTopicKey = isCustom
    ? `custom_${normalizeVN(cleanCustomTopic).slice(0, 40) || 'topic'}`
    : topicPref;

  const cfg = isCustom
    ? {
        guide: `BẮT BUỘC TUYỆT ĐỐI THEO CHỦ ĐỀ NGƯỜI CHƠI TỰ NHẬP: "${cleanCustomTopic}".${cleanCustomNote ? ` Phạm vi / ghi chú thêm: "${cleanCustomNote}".` : ''}`,
        subAngles: [
          `Chọn 2 đối tượng/nhân vật rất nổi tiếng, dễ nhận diện nhưng khác biệt rõ ràng thuộc chủ đề "${cleanCustomTopic}"`,
          `Chọn 2 cái tên tiêu biểu, thú vị mà người Việt Nam quen thuộc trong chủ đề "${cleanCustomTopic}"`
        ]
      }
    : (TOPIC_CONFIGS[topicPref] || TOPIC_CONFIGS.random);

  const blocked = getBlockedTargets(storageTopicKey, roomUsed);
  const blockedNormSet = new Set(blocked.map(normalizeVN));

  // Chỉ dùng kho thẻ có sẵn khi KHÔNG phải chủ đề tự tạo
  if (!isCustom) {
    // 1. Riêng 2 chủ đề 55+ thẻ (anime, vn_food): Ưu tiên kho có sẵn, hết thẻ không trùng mới gọi API
    if ((topicPref === 'anime' || topicPref === 'vn_food') && FALLBACK_DECKS[topicPref]) {
      const deck = FALLBACK_DECKS[topicPref];
      const freshItems = deck.items.filter(it => !blockedNormSet.has(normalizeVN(it.name)));
      if (freshItems.length >= 2) {
        const shuffled = [...freshItems].sort(() => Math.random() - 0.5);
        rememberUsedTargets(storageTopicKey, [shuffled[0].name, shuffled[1].name]);
        return {
          topic: { name: deck.topicName, description: deck.topicDescription },
          p1Secret: shuffled[0],
          p2Secret: shuffled[1],
          source: 'LOCAL_RICH_55'
        };
      }
    } else if (Math.random() < 0.2) {
      // 2. Các chủ đề còn lại: 20% lấy kho sẵn (nếu còn >= 2 thẻ mới), 80% ưu tiên gọi API
      const deck = getLocalDeckForTopic(topicPref);
      const freshItems = deck.items.filter(it => !blockedNormSet.has(normalizeVN(it.name)));
      if (freshItems.length >= 2) {
        const shuffled = [...freshItems].sort(() => Math.random() - 0.5);
        rememberUsedTargets(storageTopicKey, [shuffled[0].name, shuffled[1].name]);
        return {
          topic: { name: deck.topicName, description: deck.topicDescription },
          p1Secret: shuffled[0],
          p2Secret: shuffled[1],
          source: 'LOCAL_DECK_20PCT'
        };
      }
    }
  }

  // 3. Gọi Gemini API (100% cho chủ đề tự tạo, 80% chủ đề thường hoặc khi 2 kho 55+ đã hết thẻ mới)
  const maxAttempts = isCustom ? 3 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const randomSubAngle = cfg.subAngles[Math.floor(Math.random() * cfg.subAngles.length)];
    const randomSeed = Math.floor(10000 + Math.random() * 90000);
    const avoidStr = blocked.length > 0
      ? `DANH SÁCH CẤM (ĐÃ CHƠI RỒI — TUYỆT ĐỐI KHÔNG CHỌN LẠI BẤT KỲ TÊN NÀO DƯỚI ĐÂY): ${blocked.join(', ')}.`
      : '';

    const systemPrompt = `Bạn là Quản Trò sáng tạo của game đoán nhân vật/đối tượng Yes/No tên là "Là ải là ai" bằng tiếng Việt.
Nhiệm vụ:
1. Chọn 1 chủ đề hấp dẫn phù hợp tuyệt đối với yêu cầu bên dưới, viết mô tả rõ ràng (1-2 câu).${isCustom ? ` Với chủ đề người chơi tự tạo "${cleanCustomTopic}", giữ đúng tinh thần và tên gọi chủ đề đó.` : ''}
2. Chọn ĐÚNG 2 nhân vật/đối tượng KHÁC NHAU nhưng CÙNG THUỘC CHỦ ĐỀ ĐÓ, đủ nổi tiếng để người Việt Nam biết và đặt câu hỏi Yes/No đoán ra được.
3. ĐA DẠNG HÓA TỐI ĐA: Tránh lặp lại các cái tên đã nằm trong danh sách cấm. Hãy chọn 2 cái tên MỚI MẺ, bất ngờ nhưng vẫn cực kỳ quen thuộc!
4. Mỗi đối tượng phải có đúng 3 gợi ý ("facts") đi từ mức độ chung chung đến cụ thể hơn, KHÔNG nhắc trực tiếp tên đối tượng trong "facts".

CHỈ TRẢ VỀ DUY NHẤT 1 JSON HỢP LỆ (không thêm chữ nào ngoài JSON):
{
  "topicName": "Tên chủ đề ngắn gọn (3-8 từ)",
  "topicDescription": "Mô tả phạm vi chủ đề trong 1-2 câu rõ ràng.",
  "p1Target": {
    "name": "Tên chuẩn phổ biến nhất của đối tượng 1",
    "aliases": ["Tên thật / Nghệ danh khác / Biệt danh 1", "Tên viết tắt nếu có"],
    "facts": ["Gợi ý 1 (rộng, không lộ tên)", "Gợi ý 2 (trung bình, không lộ tên)", "Gợi ý 3 (dấu ấn / đặc trưng, không lộ tên)"]
  },
  "p2Target": {
    "name": "Tên chuẩn phổ biến nhất của đối tượng 2 (PHẢI KHÁC đối tượng 1)",
    "aliases": ["Tên thật / Nghệ danh khác / Biệt danh 2", "Tên viết tắt nếu có"],
    "facts": ["Gợi ý 1 (rộng, không lộ tên)", "Gợi ý 2 (trung bình, không lộ tên)", "Gợi ý 3 (dấu ấn / đặc trưng, không lộ tên)"]
  }
}`;

    const userPrompt = `Mã ngẫu nhiên phiên này: #${randomSeed} (Lần thử ${attempt + 1}).
Yêu cầu chủ đề chính: ${cfg.guide}
Góc khai thác gợi ý cho ván này để không bị lặp lại ván trước: "${randomSubAngle}".
${avoidStr}
Hãy tạo vòng chơi mới thật cuốn hút!`;

    try {
      const raw = await callGeminiText(API_GAMEMASTER_KEY, systemPrompt, userPrompt, isCustom ? 0.9 : 1.0, 16000);
      const parsed = extractJSON(raw);
      if (
        parsed &&
        parsed.topicName &&
        parsed.topicDescription &&
        parsed.p1Target?.name &&
        parsed.p2Target?.name
      ) {
        const n1 = normalizeVN(parsed.p1Target.name);
        const n2 = normalizeVN(parsed.p2Target.name);
        const isDuplicateWithSelf = n1 === n2;
        const isInBlacklist = blockedNormSet.has(n1) || blockedNormSet.has(n2);

        if (!isDuplicateWithSelf && (!isInBlacklist || attempt === maxAttempts - 1)) {
          const p1Secret = {
            name: String(parsed.p1Target.name).trim(),
            aliases: Array.isArray(parsed.p1Target.aliases) ? parsed.p1Target.aliases.map(String) : [],
            facts: Array.isArray(parsed.p1Target.facts) ? parsed.p1Target.facts.slice(0, 3).map(String) : []
          };
          const p2Secret = {
            name: String(parsed.p2Target.name).trim(),
            aliases: Array.isArray(parsed.p2Target.aliases) ? parsed.p2Target.aliases.map(String) : [],
            facts: Array.isArray(parsed.p2Target.facts) ? parsed.p2Target.facts.slice(0, 3).map(String) : []
          };
          rememberUsedTargets(storageTopicKey, [p1Secret.name, p2Secret.name]);
          return {
            topic: {
              name: String(parsed.topicName).trim(),
              description: String(parsed.topicDescription).trim()
            },
            p1Secret,
            p2Secret,
            source: isCustom ? 'AI_CUSTOM_TOPIC' : 'AI_GAMEMASTER'
          };
        }
      }
    } catch (err) {
      console.error('GameMaster thu lan', attempt + 1, 'bi loi:', err.message);
    }
  }

  // Nếu là chủ đề tự tạo mà API lỗi cả 3 lần thì báo lỗi để không bốc nhầm chủ đề khác
  if (isCustom) {
    throw new Error(`Không tạo được bộ thẻ cho chủ đề "${cleanCustomTopic}" do API đang bận.`);
  }

  // 4. Fallback khi API lỗi (chỉ áp dụng cho chủ đề mặc định)
  const chosenDeck = getLocalDeckForTopic(topicPref);
  let freshItems = chosenDeck.items.filter(it => !blockedNormSet.has(normalizeVN(it.name)));
  if (freshItems.length < 2) {
    usedTargetsByTopic[storageTopicKey] = [];
    saveUsedTargets();
    freshItems = [...chosenDeck.items];
  }
  const shuffled = [...freshItems].sort(() => Math.random() - 0.5);
  rememberUsedTargets(storageTopicKey, [shuffled[0].name, shuffled[1].name]);

  return {
    topic: { name: chosenDeck.topicName, description: chosenDeck.topicDescription },
    p1Secret: shuffled[0],
    p2Secret: shuffled[1],
    source: 'FALLBACK_ERROR'
  };
}

async function judgeGuessWithGameMaster(guesserName, guessText, targetSecret, topicName) {
  const gNorm = normalizeVN(guessText);
  if (!gNorm) {
    return { correct: false, announcement: `⚖️ Quản trò công bố: ${guesserName} chưa nhập đáp án!` };
  }

  const sys = `Bạn là Trọng Tài / Quản Trò công tâm của game đoán nhân vật "Là ải là ai".
Nhiệm vụ: Chấm xem đáp án mà người chơi đoán có ĐÚNG LÀ CÙNG MỘT NHÂN VẬT/ĐỐI TƯỢNG với Đáp Án Bí Mật hay không, rồi viết 1 câu công bố ngắn gọn, sinh động bằng tiếng Việt.

QUY TẮC CHẤM RẤT QUAN TRỌNG:
1. CHẤP NHẬN LÀ ĐÚNG (correct: true) nếu người chơi gõ:
   - Tên thật, nghệ danh, biệt danh cực phổ biến hoặc tên rút gọn rõ ràng chỉ đích danh đối tượng đó (Ví dụ đáp án "Sơn Tùng M-TP" thì "Son tung MTP", "Son tung", "Nguyễn Thanh Tùng", "M-TP" ĐỀU ĐÚNG; đáp án "Phở bò" thì "Pho", "Pho bo" ĐỀU ĐÚNG; đáp án "Monkey D. Luffy" thì "Luffy" ĐỀU ĐÚNG).
   - Thiếu dấu tiếng Việt hoặc sai chính tả nhẹ (1-2 ký tự) nhưng đọc lên biết chắc chắn là đối tượng đó.
2. CHẤM LÀ SAI (correct: false) nếu:
   - Là nhân vật/món ăn/hãng khác, hoặc nói quá chung chung (ví dụ chỉ nói "ca sĩ nam", "món bún").
3. Khi chấm SAI, TUYỆT ĐỐI KHÔNG làm lộ tên Đáp Án Bí Mật trong câu công bố!
4. Khi chấm ĐÚNG, hãy công bố vang dội tên đầy đủ của Đáp Án Bí Mật.

CHỈ TRẢ VỀ JSON HỢP LỆ:
{"correct": true hoặc false, "announcement": "Câu công bố của Quản trò (dưới 25 từ)"}`;

  const usr = `Chủ đề: "${topicName}"
Đáp án bí mật: "${targetSecret.name}" (Tên khác/biệt danh: ${(targetSecret.aliases || []).join(', ') || 'Không có'})
Người chơi "${guesserName}" chốt đáp án: "${guessText}"`;

  try {
    const raw = await callGeminiText(API_GAMEMASTER_KEY, sys, usr, 0.15, 14000);
    const parsed = extractJSON(raw);
    if (parsed && typeof parsed.correct === 'boolean') {
      const ann = String(parsed.announcement || '').trim();
      return {
        correct: parsed.correct,
        announcement: ann || (parsed.correct
          ? `🎉 Chính xác! "${guessText}" chính là "${targetSecret.name}"!`
          : `❌ Rất tiếc, "${guessText}" chưa phải đáp án bí mật!`)
      };
    }
  } catch (e) {
    console.error('Loi Quan tro cham dap an:', e.message);
  }

  const allValidNames = [targetSecret.name, ...(targetSecret.aliases || [])].map(normalizeVN).filter(Boolean);
  for (const valid of allValidNames) {
    if (gNorm === valid || (gNorm.length >= 4 && valid.includes(gNorm)) || (valid.length >= 4 && gNorm.includes(valid))) {
      return {
        correct: true,
        announcement: `🎉 Quản trò công bố: Chính xác! "${guessText}" trùng khớp với "${targetSecret.name}"!`
      };
    }
  }
  return {
    correct: false,
    announcement: `❌ Quản trò công bố: Rất tiếc, "${guessText}" chưa phải đáp án bí mật!`
  };
}

// ================= HÀM ĐỐI THỦ AI THÁM TỬ (DÙNG API MỚI) =================
async function aiOpponentAnswer(aiSecret, topic, questionText, difficulty = 'easy') {
  const noteRule = difficulty === 'hard'
    ? `Viết 1 câu phản hồi cực ngắn (tối đa 8 từ), kín tiếng, TUYỆT ĐỐI KHÔNG cho thêm bất kỳ manh mối hay gợi ý phụ nào về "${aiSecret.name}".`
    : `Viết kèm 1 câu bình luận ngắn (tối đa 12 từ), thân thiện, KHÔNG tiết lộ tên "${aiSecret.name}".`;

  const sys = `Bạn là đối thủ AI giữ thẻ bí mật trong game hỏi đáp Yes/No "Là ải là ai".
Đáp án bí mật BẠN ĐANG GIỮ: "${aiSecret.name}" (Tên gọi khác: ${(aiSecret.aliases || []).join(', ')})
Chủ đề: ${topic.name} (${topic.description})
Dữ kiện tham khảo: ${(aiSecret.facts || []).join('; ')}.

Nhiệm vụ: Trả lời TRUNG THỰC, CHÍNH XÁC câu hỏi của người chơi về "${aiSecret.name}".
Chỉ được chọn ĐÚNG 1 trong 5 nhãn sau:
- "YES": Chắc chắn đúng.
- "NO": Chắc chắn sai.
- "MAYBE": Có thể / Đúng một phần / Tùy góc nhìn.
- "PROBABLY_NO": Hình như không / Thiên về sai nhưng không dám khẳng định 100%.
- "DONT_KNOW": Không biết / Thông tin quá riêng tư hoặc không rõ.

${noteRule}
CHỈ TRẢ VỀ JSON HỢP LỆ: {"answer": "YES"|"NO"|"MAYBE"|"PROBABLY_NO"|"DONT_KNOW", "note": "..."}`;

  const usr = `Đối thủ hỏi bạn: "${questionText}"`;

  try {
    const raw = await callGeminiText(API_OPPONENT_KEY, sys, usr, 0.25, 14000);
    const parsed = extractJSON(raw);
    if (parsed && VALID_ANSWERS.includes(parsed.answer)) {
      return {
        answer: parsed.answer,
        note: String(parsed.note || '').slice(0, 110)
      };
    }
  } catch (err) {
    console.error('Loi AI Opponent tra loi:', err.message);
  }

  return { answer: 'MAYBE', note: 'Câu này hơi khó nói chắc nhé!' };
}

async function aiOpponentThinkAndAct(topic, aiHistory, aiSecretName, targetSecretForGuard) {
  const askedLines = aiHistory.map((item, idx) => {
    if (item.isGuess) {
      return `${idx + 1}. [ĐOÁN THỬ TÊN] "${item.question}" => KẾT QUẢ TỪ QUẢN TRÒ: SAI (Tuyệt đối KHÔNG đoán lại tên này!)`;
    }
    const ansLabel = ANSWER_LABELS_VI[item.answer] || item.answer;
    return `${idx + 1}. [HỎI THÔNG TIN] "${item.question}" => ĐỐI THỦ TRẢ LỜI: ${ansLabel}${item.answerNote ? ` (${item.answerNote})` : ''}`;
  }).join('\n');

  const totalQuestions = aiHistory.filter(i => !i.isGuess).length;
  const wrongGuesses = aiHistory.filter(i => i.isGuess).map(i => i.question);

  let questionsSinceLastGuess = 0;
  for (let i = aiHistory.length - 1; i >= 0; i--) {
    if (aiHistory[i].isGuess) break;
    questionsSinceLastGuess++;
  }

  const hasGuessedBefore = wrongGuesses.length > 0;
  const allowGuess = hasGuessedBefore
    ? (questionsSinceLastGuess >= 3)
    : (totalQuestions >= 4);

  const actionRule = allowGuess
    ? `QUY TẮC CHỐT ĐÁP ÁN:
- Nếu bạn đã nghĩ ra đích danh 1 cái tên cụ thể và tự tin >= 85% (KHÁC các tên đã đoán sai: ${wrongGuesses.join(', ') || 'chưa có'}), BẮT BUỘC dùng "action": "guess" và CHỈ điền đúng tên đối tượng đó vào "text" để Quản trò chấm thắng LUÔN trong lượt này!
- TUYỆT ĐỐI CẤM dùng "action": "ask" để hỏi kiểu "Có phải là [Tên nhân vật/hãng/món] không?" vì làm thế cực kỳ vô lý và mất thêm 1 lượt!
- Nếu vẫn còn nhiều ứng viên chưa chắc chắn, chọn "action": "ask" để hỏi về ĐẶC ĐIỂM / THUỘC TÍNH phân loại thêm.`
    : `LỆNH CẤM ĐOÁN Ở LƯỢT NÀY:
- Bạn BẮT BUỘC phải chọn "action": "ask" để hỏi về ĐẶC ĐIỂM / THUỘC TÍNH chung (${hasGuessedBefore ? `mới hỏi thêm ${questionsSinceLastGuess}/3 câu sau lần đoán sai` : `mới hỏi ${totalQuestions}/4 câu khởi đầu`}).
- TUYỆT ĐỐI CẤM chọn "guess" VÀ TUYỆT ĐỐI CẤM hỏi đích danh tên bất kỳ nhân vật/hãng/món cụ thể nào (cấm hỏi "Có phải là [Tên] không?").`;

  const sys = `Bạn là "AI Thám Tử" — cao thủ suy luận logic trong game hỏi đáp Yes/No "Là ải là ai".
Chủ đề trận đấu: "${topic.name}"
Mô tả chủ đề: "${topic.description}"
(Lưu ý: Thẻ bí mật của riêng bạn là "${aiSecretName}", nên đáp án của đối thủ CHẮC CHẮN KHÁC "${aiSecretName}".)

${actionRule}

CHIẾN THUẬT HỎI THÔNG TIN THÔNG MINH:
1. Khi chọn "action": "ask", CHỈ hỏi đặc điểm phân loại phù hợp với chủ đề "${topic.name}":
   - Nếu là người/nhân vật Anime/Game/Thể thao: Giới tính, quốc tịch/thế giới, vai trò (nhân vật chính/phản diện/thầy giáo/ca sĩ/rapper/vị trí thi đấu...), năng lực/nghề nghiệp, ngoại hình (màu tóc, vũ khí, trang phục...), tác phẩm/CLB...
   - Nếu là món ăn/đồ uống: Món nước hay món khô -> Đặc sản miền nào -> Ăn chính hay ăn vặt -> Nguyên liệu chính -> Hương vị đặc trưng...
   - Nếu là hãng xe/thương hiệu/đồ vật/động vật/quốc gia/phim ảnh: Khu vực xuất xứ -> Phân loại chính -> Kích thước/màu sắc/công dụng/đặc điểm biểu tượng...
   KHÔNG BAO GIỜ nhắc tên đích danh ứng viên trong câu hỏi Yes/No!
2. Đọc kỹ lịch sử câu trả lời để hỏi thông tin MỚI HOÀN TOÀN, không lặp ý cũ.
3. Khi chọn "action": "guess", "text" CHỈ chứa ĐÚNG TÊN nhân vật/đối tượng (Ví dụ: "Sơn Tùng M-TP", "Phở bò", "Gojo Satoru"), không viết thành câu hỏi.

CHỈ TRẢ VỀ JSON HỢP LỆ:
{
  "action": "${allowGuess ? 'ask" hoặc "guess' : 'ask'}",
  "text": "1 câu hỏi thuộc tính Yes/No sắc bén HOẶC đúng Tên đối tượng chốt đoán",
  "taunt": "1 câu bình luận suy luận cực ngắn (dưới 12 từ)"
}`;

  const usr = askedLines
    ? `Lịch sử điều tra của bạn cho tới lúc này:\n${askedLines}\n\nHãy suy luận và đưa ra nước đi tiếp theo khôn ngoan nhất!`
    : `Đây là lượt hỏi ĐẦU TIÊN trong chủ đề "${topic.name}". Hãy đặt 1 câu hỏi Yes/No phân loại rộng thật thông minh!`;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const extraNote = attempt === 1
        ? '\nNHẮC LẠI NGHIÊM NGẶT: BẮT BUỘC trả về "action": "ask" với một câu hỏi về ĐẶC ĐIỂM / THUỘC TÍNH chung, TUYỆT ĐỐI KHÔNG nhắc tên đối tượng cụ thể nào!'
        : '';
      const raw = await callGeminiText(API_OPPONENT_KEY, sys, usr + extraNote, 0.5, 14000);
      const parsed = extractJSON(raw);

      if (parsed && parsed.text) {
        let act = parsed.action === 'guess' ? 'guess' : 'ask';
        let txt = String(parsed.text).trim().slice(0, 180);
        const taunt = String(parsed.taunt || 'Đang khoanh vùng dần rồi...').slice(0, 100);

        if (act === 'ask') {
          const check = detectDirectNameQuestion(txt, targetSecretForGuard);
          if (check.isDirectName && check.extractedName) {
            const alreadyGuessedWrong = wrongGuesses.some(w => normalizeVN(w) === normalizeVN(check.extractedName));
            if (allowGuess && !alreadyGuessedWrong) {
              return {
                action: 'guess',
                text: check.extractedName,
                taunt: taunt || 'Chốt thẳng đáp án luôn!'
              };
            } else {
              continue;
            }
          }
        }

        const repeatedWrongGuess = act === 'guess' && wrongGuesses.some(w => normalizeVN(w) === normalizeVN(txt));
        if ((!allowGuess && act === 'guess') || repeatedWrongGuess) {
          continue;
        }

        return { action: act, text: txt, taunt };
      }
    } catch (err) {
      console.error('Loi AI Opponent dat cau hoi:', err.message);
    }
  }

  const fallbackPool = [
    'Đối tượng bí mật của bạn có xuất xứ từ Việt Nam không?',
    'Đối tượng này có phải là con người thật đang còn sống không?',
    'Đối tượng này có cực kỳ phổ biến với giới trẻ Việt Nam hiện nay không?',
    'Đối tượng này có liên quan đến chiến đấu hoặc hành động không?',
    'Đối tượng này có phải là món ăn có nước dùng không?',
    'Tên gọi phổ biến nhất của đối tượng này có nhiều hơn 2 từ phải không?',
    'Đối tượng này có gắn liền với một đặc điểm ngoại hình hoặc hương vị rất dễ nhận ra không?',
    'Đối tượng này có liên quan đến khu vực Châu Á không?'
  ];
  const askedNorms = aiHistory.map(h => normalizeVN(h.question));
  const freshFallback = fallbackPool.find(q => !askedNorms.includes(normalizeVN(q))) || fallbackPool[totalQuestions % fallbackPool.length];

  return {
    action: 'ask',
    text: freshFallback,
    taunt: 'Hỏi thêm dữ kiện cho chắc ăn đã!'
  };
}

// ================= QUẢN LÝ PHIÊN & 3 BÀN TRÒN CỐ ĐỊNH TRONG HẦM CỔ =================
const sessions = {};         // sessionId -> { sessionId, socketId, name, nameKey, avatar, character, x, y, roomId, disconnected }
const socketToSession = {};  // socketId -> sessionId
const disconnectTimers = {}; // sessionId -> Timeout
const DISCONNECT_GRACE_MS = 180000; // Giữ ghế 3 phút

const TABLE_IDS = ['TABLE_1', 'TABLE_2', 'TABLE_3'];
const rooms = {};
const lobbyChat = [];

function createAiSeatPlayer() {
  return {
    sessionId: 'AI_OPPONENT',
    name: 'AI Thám Tử',
    avatar: '🤖',
    character: null,
    isAI: true,
    disconnected: false,
    guessAttempts: 0,
    secret: null
  };
}

function createEmptyTable(index) {
  const id = `TABLE_${index}`;
  return {
    id,
    name: `Bàn Tròn Số ${index}`,
    mode: 'pvp', // Khi ngồi vào bàn trống, chủ bàn tự chọn Robot AI hoặc 1v1
    difficulty: 'easy',
    topicPref: 'random',
    customTopic: '',
    customTopicNote: '',
    status: 'waiting',
    hostSessionId: null,
    roundToken: 0,
    actionToken: 0,
    players: { p1: null, p2: null },
    spectators: {},
    topic: { name: '', description: '' },
    turnSide: 'p1',
    turnPhase: 'asking',
    pendingQuestion: null,
    qaHistory: [],
    spectatorChat: [],
    winnerSide: null,
    winReason: '',
    usedTargets: [],
    aiThinking: false,
    judgingGuess: false,
    hintsRevealed: 0,
    restartRequest: null,
    restartNotice: ''
  };
}

function resetTableToEmpty(room) {
  if (!room) return;
  room.roundToken = (room.roundToken || 0) + 1;
  room.actionToken = (room.actionToken || 0) + 1;
  room.mode = 'pvp';
  room.difficulty = 'easy';
  room.topicPref = 'random';
  room.customTopic = '';
  room.customTopicNote = '';
  room.status = 'waiting';
  room.hostSessionId = null;
  room.players = { p1: null, p2: null };
  room.topic = { name: '', description: '' };
  room.turnSide = 'p1';
  room.turnPhase = 'asking';
  room.pendingQuestion = null;
  room.qaHistory = [];
  room.spectatorChat = [];
  room.winnerSide = null;
  room.winReason = '';
  room.aiThinking = false;
  room.judgingGuess = false;
  room.hintsRevealed = 0;
  room.restartRequest = null;
  room.restartNotice = '';
}

// Khởi tạo cố định đúng 3 bàn tròn gỗ xưa
for (let i = 1; i <= 3; i++) {
  rooms[`TABLE_${i}`] = createEmptyTable(i);
}

function getUserBySocket(socketId) {
  const sid = socketToSession[socketId];
  return sid ? sessions[sid] : null;
}

function getPlayerSide(room, user) {
  if (!room || !user) return null;
  if (room.players.p1 && room.players.p1.sessionId === user.sessionId) return 'p1';
  if (room.players.p2 && room.players.p2.sessionId === user.sessionId) return 'p2';
  return null;
}

function getRoomRecipientSockets(room) {
  const recipientSockets = new Set();
  if (!room) return recipientSockets;
  if (room.players.p1 && !room.players.p1.isAI) {
    const u1 = sessions[room.players.p1.sessionId];
    if (u1 && u1.socketId && !u1.disconnected) recipientSockets.add(u1.socketId);
  }
  if (room.players.p2 && !room.players.p2.isAI) {
    const u2 = sessions[room.players.p2.sessionId];
    if (u2 && u2.socketId && !u2.disconnected) recipientSockets.add(u2.socketId);
  }
  Object.keys(room.spectators).forEach(s => {
    const sp = sessions[s];
    if (sp && sp.socketId && !sp.disconnected) recipientSockets.add(sp.socketId);
  });
  Object.values(sessions).forEach(u => {
    if (u.roomId === room.id && u.socketId && !u.disconnected) recipientSockets.add(u.socketId);
  });
  return recipientSockets;
}

function getLobbyState() {
  const roomList = TABLE_IDS.map(id => {
    const r = rooms[id];
    return {
      id: r.id,
      name: r.name,
      mode: r.mode,
      difficulty: r.difficulty,
      topicPref: r.topicPref,
      customTopic: r.customTopic || '',
      status: r.status,
      topicName: r.topic?.name || '',
      p1: r.players.p1 ? {
        name: r.players.p1.name,
        avatar: r.players.p1.avatar,
        character: r.players.p1.character || sanitizeCharacter(),
        isAI: false
      } : null,
      p2: r.players.p2 ? {
        name: r.players.p2.name,
        avatar: r.players.p2.avatar,
        character: r.players.p2.character || sanitizeCharacter(),
        isAI: Boolean(r.players.p2.isAI)
      } : null,
      spectatorCount: Object.keys(r.spectators).length,
      qaCount: r.qaHistory.length
    };
  });

  const usersList = Object.values(sessions)
    .filter(u => !u.disconnected)
    .map(u => ({
      id: u.sessionId,
      name: u.name,
      avatar: u.avatar,
      character: u.character || sanitizeCharacter(),
      x: typeof u.x === 'number' ? u.x : 50,
      y: typeof u.y === 'number' ? u.y : 85,
      inRoom: Boolean(u.roomId)
    }));

  return {
    rooms: roomList,
    onlineUsers: usersList
  };
}

function getAdminPayload() {
  const onlineCount = Object.values(sessions).filter(u => !u.disconnected).length;
  const activeRoomsCount = TABLE_IDS.filter(id => {
    const r = rooms[id];
    return Boolean((r.players.p1 && !r.players.p1.isAI) || (r.players.p2 && !r.players.p2.isAI));
  }).length;

  return {
    serverStartedAt: adminStats.serverStartedAt,
    totalLogins: adminStats.totalLogins,
    totalRoomsCreated: adminStats.totalRoomsCreated,
    onlineCount,
    activeRoomsCount,
    loginLogs: adminStats.loginLogs.slice(0, 100),
    roomLogs: adminStats.roomLogs.slice(0, 100)
  };
}

function broadcastAdminStats() {
  const payload = getAdminPayload();
  for (const u of Object.values(sessions)) {
    if (!u.disconnected && u.socketId && isAdminUser(u.name)) {
      io.to(u.socketId).emit('admin_stats_update', payload);
    }
  }
}

function broadcastLobby() {
  io.emit('lobby_update', getLobbyState());
  broadcastAdminStats();
}

function serializeRoomForSession(room, viewerSessionId) {
  let role = 'spectator';
  if (room.players.p1 && room.players.p1.sessionId === viewerSessionId) role = 'p1';
  else if (room.players.p2 && room.players.p2.sessionId === viewerSessionId) role = 'p2';

  const revealAll = room.status === 'finished' || role === 'spectator';

  const maskPlayer = (pl, side) => {
    if (!pl) return null;
    const canSeeSecret = revealAll || role === side;
    return {
      sessionId: pl.sessionId,
      name: pl.name,
      avatar: pl.avatar,
      character: pl.character || sanitizeCharacter(),
      isAI: Boolean(pl.isAI),
      disconnected: Boolean(pl.disconnected),
      guessAttempts: pl.guessAttempts || 0,
      secret: canSeeSecret ? pl.secret : null
    };
  };

  const maxHints = room.mode === 'pvai' && room.difficulty === 'easy'
    ? Math.min(3, (room.players.p2?.secret?.facts || []).length)
    : 0;

  return {
    id: room.id,
    name: room.name,
    mode: room.mode,
    difficulty: room.difficulty,
    topicPref: room.topicPref,
    customTopic: room.customTopic || '',
    customTopicNote: room.customTopicNote || '',
    status: room.status,
    isHost: room.hostSessionId === viewerSessionId,
    role,
    topic: room.topic,
    players: {
      p1: maskPlayer(room.players.p1, 'p1'),
      p2: maskPlayer(room.players.p2, 'p2')
    },
    spectators: Object.values(room.spectators),
    turnSide: room.turnSide,
    turnPhase: room.turnPhase,
    pendingQuestion: room.pendingQuestion,
    qaHistory: room.qaHistory,
    spectatorChat: (role === 'spectator' || room.status !== 'playing') ? room.spectatorChat : [],
    winnerSide: room.winnerSide,
    winReason: room.winReason,
    aiThinking: Boolean(room.aiThinking),
    judgingGuess: Boolean(room.judgingGuess),
    hintsRevealed: room.hintsRevealed || 0,
    maxHints,
    restartRequest: room.restartRequest || null,
    restartNotice: room.restartNotice || ''
  };
}

function broadcastRoom(room) {
  if (!room) return;
  const recipientSessions = new Set();
  if (room.players.p1 && !room.players.p1.isAI) recipientSessions.add(room.players.p1.sessionId);
  if (room.players.p2 && !room.players.p2.isAI) recipientSessions.add(room.players.p2.sessionId);
  Object.keys(room.spectators).forEach(sessId => recipientSessions.add(sessId));

  for (const sessId of recipientSessions) {
    const u = sessions[sessId];
    if (u && u.socketId && !u.disconnected) {
      io.to(u.socketId).emit('room_update', serializeRoomForSession(room, sessId));
    }
  }
}

function recordMatchResult(room, winnerSide, reason) {
  if (room.status === 'finished') return;
  room.actionToken = (room.actionToken || 0) + 1;
  room.status = 'finished';
  room.winnerSide = winnerSide;
  room.winReason = reason;
  room.pendingQuestion = null;
  room.aiThinking = false;
  room.judgingGuess = false;
  room.restartRequest = null;

  broadcastRoom(room);
  broadcastLobby();
}

function resetRoomForRestart(room, noteText = '') {
  if (!room) return;
  room.roundToken = (room.roundToken || 0) + 1;
  room.actionToken = (room.actionToken || 0) + 1;
  room.status = 'waiting';
  room.topic = { name: '', description: '' };
  room.winnerSide = null;
  room.winReason = '';
  room.qaHistory = [];
  room.pendingQuestion = null;
  room.aiThinking = false;
  room.judgingGuess = false;
  room.hintsRevealed = 0;
  room.restartRequest = null;
  room.restartNotice = noteText;
  if (room.players.p1) {
    room.players.p1.secret = null;
    room.players.p1.guessAttempts = 0;
  }
  if (room.players.p2) {
    room.players.p2.secret = null;
    room.players.p2.guessAttempts = 0;
  }
  broadcastRoom(room);
  broadcastLobby();
}

async function startMatchInRoom(room) {
  if (!room || !room.players.p1 || !room.players.p2) return;
  room.roundToken = (room.roundToken || 0) + 1;
  room.actionToken = (room.actionToken || 0) + 1;
  const myRoundToken = room.roundToken;

  room.status = 'generating';
  room.winnerSide = null;
  room.winReason = '';
  room.qaHistory = [];
  room.pendingQuestion = null;
  room.aiThinking = false;
  room.judgingGuess = false;
  room.hintsRevealed = 0;
  room.restartRequest = null;
  room.restartNotice = '';
  room.players.p1.guessAttempts = 0;
  room.players.p2.guessAttempts = 0;
  room.players.p1.secret = null;
  room.players.p2.secret = null;

  // Ghi nhận log tạo trận cho trang Quản lý (Trungdq)
  adminStats.totalRoomsCreated += 1;
  adminStats.roomLogs.unshift({
    roomId: room.id,
    roomName: room.name,
    creator: room.players.p1.name,
    creatorAvatar: room.players.p1.avatar,
    mode: room.mode,
    difficulty: room.difficulty,
    topicPref: room.topicPref,
    customTopic: room.topicPref === 'custom' ? (room.customTopic || '') : '',
    time: Date.now()
  });
  if (adminStats.roomLogs.length > 200) adminStats.roomLogs.pop();
  saveAdminStats();

  broadcastRoom(room);
  broadcastLobby();

  try {
    const round = await generateRoundWithGameMaster(
      room.topicPref,
      room.usedTargets,
      room.customTopic,
      room.customTopicNote
    );
    if (!rooms[room.id] || room.roundToken !== myRoundToken) return;

    room.topic = round.topic;
    room.players.p1.secret = round.p1Secret;
    room.players.p2.secret = round.p2Secret;
    room.usedTargets.push(round.p1Secret.name, round.p2Secret.name);
    if (room.usedTargets.length > 40) room.usedTargets = room.usedTargets.slice(-40);

    room.status = 'playing';
    room.turnSide = room.mode === 'pvai' ? 'p2' : 'p1';
    room.turnPhase = 'asking';
    room.actionToken += 1;
  } catch (err) {
    console.error('Loi tao van moi:', err.message);
    if (rooms[room.id] && room.roundToken === myRoundToken) {
      room.status = 'waiting';
      if (room.topicPref === 'custom') {
        room.restartNotice = `⚠️ ${err.message || 'API đang bận, chưa tạo được thẻ cho chủ đề riêng. Hãy thử bấm Bắt Đầu lại nhé!'}`;
      }
    }
  } finally {
    if (rooms[room.id] && room.roundToken === myRoundToken) {
      broadcastRoom(room);
      broadcastLobby();
      // Trong chế độ 1vAI: Robot AI tự động hỏi câu đầu tiên ngay khi ván bắt đầu
      if (room.mode === 'pvai' && room.status === 'playing' && room.turnSide === 'p2') {
        triggerAITurn(room);
      }
    }
  }
}

async function triggerAITurn(room) {
  if (!room || room.status !== 'playing' || room.mode !== 'pvai') return;
  if (room.turnSide !== 'p2' || room.turnPhase !== 'asking' || room.aiThinking || room.pendingQuestion) return;

  const myRoundToken = room.roundToken;
  room.actionToken = (room.actionToken || 0) + 1;
  const myActionToken = room.actionToken;

  room.aiThinking = true;
  broadcastRoom(room);

  try {
    await new Promise(r => setTimeout(r, 900));
    if (
      !rooms[room.id] ||
      room.status !== 'playing' ||
      room.roundToken !== myRoundToken ||
      room.actionToken !== myActionToken ||
      room.turnSide !== 'p2'
    ) return;

    const aiHistory = room.qaHistory.filter(item => !item.isHint && !item.isSystem && item.bySide === 'p2');
    const decision = await aiOpponentThinkAndAct(
      room.topic,
      aiHistory,
      room.players.p2.secret?.name || '',
      room.players.p1.secret
    );

    if (
      !rooms[room.id] ||
      room.status !== 'playing' ||
      room.roundToken !== myRoundToken ||
      room.actionToken !== myActionToken ||
      room.turnSide !== 'p2'
    ) return;
    room.aiThinking = false;

    if (decision.action === 'guess') {
      room.judgingGuess = true;
      broadcastRoom(room);

      room.players.p2.guessAttempts = (room.players.p2.guessAttempts || 0) + 1;
      const verdict = await judgeGuessWithGameMaster(
        room.players.p2.name,
        decision.text,
        room.players.p1.secret,
        room.topic.name
      );

      if (
        !rooms[room.id] ||
        room.status !== 'playing' ||
        room.roundToken !== myRoundToken ||
        room.actionToken !== myActionToken
      ) return;
      room.judgingGuess = false;

      room.qaHistory.push({
        id: Date.now(),
        bySide: 'p2',
        byName: room.players.p2.name,
        question: decision.text,
        taunt: decision.taunt,
        isGuess: true,
        guessCorrect: verdict.correct,
        judgeAnnouncement: verdict.announcement,
        time: Date.now()
      });

      if (verdict.correct) {
        recordMatchResult(room, 'p2', verdict.announcement);
        return;
      } else {
        room.turnSide = 'p1';
        room.turnPhase = 'asking';
        room.actionToken += 1;
        broadcastRoom(room);
        return;
      }
    } else {
      room.pendingQuestion = {
        id: Date.now(),
        bySide: 'p2',
        byName: room.players.p2.name,
        text: decision.text,
        taunt: decision.taunt,
        time: Date.now()
      };
      room.turnPhase = 'answering';
      room.actionToken += 1;
      broadcastRoom(room);
    }
  } catch (err) {
    console.error('Loi luot AI:', err.message);
    if (rooms[room.id] && room.roundToken === myRoundToken && room.actionToken === myActionToken) {
      room.aiThinking = false;
      room.judgingGuess = false;
      room.turnSide = 'p1';
      room.turnPhase = 'asking';
      room.actionToken += 1;
      broadcastRoom(room);
    }
  }
}

function removeSessionFromRoom(sessionId, reasonMsg = '') {
  const user = sessions[sessionId];
  if (!user || !user.roomId) return;
  const room = rooms[user.roomId];
  user.roomId = null;
  if (!room) return;

  if (room.spectators[sessionId]) {
    delete room.spectators[sessionId];
    broadcastRoom(room);
    broadcastLobby();
    return;
  }

  let leavingSide = null;
  if (room.players.p1 && room.players.p1.sessionId === sessionId) leavingSide = 'p1';
  else if (room.players.p2 && room.players.p2.sessionId === sessionId) leavingSide = 'p2';

  if (!leavingSide) return;

  room.roundToken = (room.roundToken || 0) + 1;
  room.actionToken = (room.actionToken || 0) + 1;

  // Nếu đang đấu với AI mà chủ bàn rời đi -> làm trống bàn (giữ nguyên bàn trong 3 bàn cố định)
  if (room.mode === 'pvai') {
    Object.keys(room.spectators).forEach(specSessId => {
      const spUser = sessions[specSessId];
      if (spUser) {
        spUser.roomId = null;
        if (spUser.socketId && !spUser.disconnected) {
          io.to(spUser.socketId).emit('kicked_to_lobby', `${room.name} đã trống do chủ bàn rời đi.`);
        }
      }
    });
    room.spectators = {};
    resetTableToEmpty(room);
    broadcastLobby();
    return;
  }

  // Chế độ 1 vs 1
  if (room.status === 'playing') {
    const otherSide = leavingSide === 'p1' ? 'p2' : 'p1';
    const leaverName = room.players[leavingSide]?.name || 'Người chơi';
    recordMatchResult(room, otherSide, `🏳️ ${leaverName} đã rời bàn (${reasonMsg || 'Bỏ cuộc'})!`);
  }

  room.players[leavingSide] = null;
  room.pendingQuestion = null;
  room.restartRequest = null;

  if (!room.players.p1 && room.players.p2 && !room.players.p2.isAI) {
    room.players.p1 = room.players.p2;
    room.players.p2 = null;
    room.hostSessionId = room.players.p1.sessionId;
    if (room.status !== 'finished') room.status = 'waiting';
  } else if (room.players.p1 && !room.players.p2) {
    if (room.status !== 'finished') room.status = 'waiting';
  }

  const hasHuman = Boolean((room.players.p1 && !room.players.p1.isAI) || (room.players.p2 && !room.players.p2.isAI));
  if (!hasHuman) {
    Object.keys(room.spectators).forEach(specSessId => {
      const spUser = sessions[specSessId];
      if (spUser) {
        spUser.roomId = null;
        if (spUser.socketId && !spUser.disconnected) {
          io.to(spUser.socketId).emit('kicked_to_lobby', `${room.name} hiện đã trống.`);
        }
      }
    });
    room.spectators = {};
    resetTableToEmpty(room);
  } else {
    broadcastRoom(room);
  }
  broadcastLobby();
}

// ================= SOCKET.IO HANDLERS =================
io.on('connection', (socket) => {
  socket.emit('lobby_update', getLobbyState());
  socket.emit('lobby_chat_update', lobbyChat);
  socket.emit('api_status_update', apiStatus);
  ensureApiTested();

  // 1. NHẬP TÊN + TẠO HÌNH NHÂN VẬT VÀO HẦM (CHỈ ACC Trungdq CẦN MẬT KHẨU "1")
  socket.on('enter_lobby', ({ name, avatar, character, sessionId, adminPassword }, cb) => {
    const cleanName = (name || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    if (!cleanName || cleanName.length < 2) {
      return cb({ ok: false, msg: 'Tên hiển thị phải có ít nhất 2 ký tự!' });
    }

    const adminFlag = isAdminUser(cleanName);
    if (adminFlag && String(adminPassword ?? '').trim() !== ADMIN_PASSWORD) {
      return cb({
        ok: false,
        requireAdminPassword: true,
        msg: 'Tài khoản quản lý cần nhập đúng mật khẩu!'
      });
    }

    const sid = (sessionId || '').trim().slice(0, 64) || `S_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const nameKey = cleanName.toLowerCase();

    const isTakenByOther = Object.values(sessions).some(
      u => u.sessionId !== sid && !u.disconnected && u.nameKey === nameKey
    );
    if (isTakenByOther) {
      return cb({ ok: false, msg: 'Tên này đang có người dùng online rồi! Hãy thêm số hoặc chọn tên khác nhé.' });
    }

    if (disconnectTimers[sid]) {
      clearTimeout(disconnectTimers[sid]);
      delete disconnectTimers[sid];
    }

    const existing = sessions[sid];
    if (existing && existing.socketId && existing.socketId !== socket.id) {
      delete socketToSession[existing.socketId];
    }

    const cleanChar = sanitizeCharacter(character || existing?.character);
    sessions[sid] = {
      sessionId: sid,
      socketId: socket.id,
      name: cleanName,
      nameKey,
      avatar: avatar || existing?.avatar || '🕵️',
      character: cleanChar,
      x: typeof existing?.x === 'number' ? existing.x : (18 + Math.floor(Math.random() * 64)),
      y: typeof existing?.y === 'number' ? existing.y : (84 + Math.floor(Math.random() * 10)),
      roomId: existing?.roomId && rooms[existing.roomId] ? existing.roomId : null,
      disconnected: false
    };
    socketToSession[socket.id] = sid;

    let resumedRoom = null;
    const u = sessions[sid];
    if (u.roomId && rooms[u.roomId]) {
      const room = rooms[u.roomId];
      const side = getPlayerSide(room, u);
      if (side) {
        room.players[side].disconnected = false;
        room.players[side].character = u.character;
        resumedRoom = serializeRoomForSession(room, sid);
        broadcastRoom(room);
      } else if (room.spectators[sid]) {
        resumedRoom = serializeRoomForSession(room, sid);
        broadcastRoom(room);
      } else {
        u.roomId = null;
      }
    }

    adminStats.totalLogins += 1;
    adminStats.loginLogs.unshift({
      name: u.name,
      avatar: u.avatar,
      time: Date.now()
    });
    if (adminStats.loginLogs.length > 200) adminStats.loginLogs.pop();
    saveAdminStats();

    broadcastLobby();
    return cb({
      ok: true,
      user: { sessionId: sid, name: u.name, avatar: u.avatar, character: u.character, isAdmin: adminFlag },
      lobby: getLobbyState(),
      lobbyChat,
      room: resumedRoom,
      adminStats: adminFlag ? getAdminPayload() : null
    });
  });

  // 2. TỰ ĐỘNG KHÔI PHỤC PHIÊN & GHẾ CŨ KHI MẠNG / ĐIỆN THOẠI NỐI LẠI
  socket.on('resume_session', ({ sessionId, name, avatar, character }, cb) => {
    const sid = (sessionId || '').trim().slice(0, 64);
    if (!sid) return cb && cb({ ok: false });

    if (disconnectTimers[sid]) {
      clearTimeout(disconnectTimers[sid]);
      delete disconnectTimers[sid];
    }

    let user = sessions[sid];
    if (user) {
      if (user.socketId && user.socketId !== socket.id) {
        delete socketToSession[user.socketId];
      }
      user.socketId = socket.id;
      user.disconnected = false;
      if (character) user.character = sanitizeCharacter(character);
      socketToSession[socket.id] = sid;

      let roomData = null;
      if (user.roomId && rooms[user.roomId]) {
        const room = rooms[user.roomId];
        const side = getPlayerSide(room, user);
        if (side) {
          room.players[side].disconnected = false;
          room.players[side].character = user.character;
          roomData = serializeRoomForSession(room, sid);
          broadcastRoom(room);
        } else if (room.spectators[sid]) {
          roomData = serializeRoomForSession(room, sid);
          broadcastRoom(room);
        } else {
          user.roomId = null;
        }
      } else {
        user.roomId = null;
      }

      broadcastLobby();
      const adminFlag = isAdminUser(user.name);
      return cb && cb({
        ok: true,
        user: { sessionId: sid, name: user.name, avatar: user.avatar, character: user.character, isAdmin: adminFlag },
        lobby: getLobbyState(),
        lobbyChat,
        room: roomData,
        adminStats: adminFlag ? getAdminPayload() : null
      });
    }

    const cleanName = (name || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    if (isAdminUser(cleanName)) {
      return cb && cb({ ok: false });
    }

    if (cleanName.length >= 2) {
      const cleanChar = sanitizeCharacter(character);
      sessions[sid] = {
        sessionId: sid,
        socketId: socket.id,
        name: cleanName,
        nameKey: cleanName.toLowerCase(),
        avatar: avatar || '🕵️',
        character: cleanChar,
        x: 18 + Math.floor(Math.random() * 64),
        y: 84 + Math.floor(Math.random() * 10),
        roomId: null,
        disconnected: false
      };
      socketToSession[socket.id] = sid;
      broadcastLobby();
      return cb && cb({
        ok: true,
        user: { sessionId: sid, name: cleanName, avatar: sessions[sid].avatar, character: cleanChar, isAdmin: false },
        lobby: getLobbyState(),
        lobbyChat,
        room: null,
        adminStats: null
      });
    }

    return cb && cb({ ok: false });
  });

  // 3. CHAT SẢNH CHUNG + HIỆN BONG BÓNG CHAT TRÊN ĐẦU NHÂN VẬT
  socket.on('lobby_chat', ({ text }) => {
    const user = getUserBySocket(socket.id);
    if (!user) return;
    const clean = (text || '').trim().slice(0, 200);
    if (!clean) return;

    lobbyChat.push({
      id: Date.now() + Math.random(),
      name: user.name,
      avatar: user.avatar,
      text: clean,
      time: Date.now()
    });
    if (lobbyChat.length > 60) lobbyChat.shift();
    io.emit('lobby_chat_update', lobbyChat);
    io.emit('lobby_speech', {
      sessionId: user.sessionId,
      name: user.name,
      text: clean.slice(0, 100),
      time: Date.now()
    });

    // Nếu đang ngồi trong bàn thì cũng hiện bong bóng thoại trên đầu cho đối thủ thấy
    if (user.roomId && rooms[user.roomId]) {
      const room = rooms[user.roomId];
      const side = getPlayerSide(room, user);
      if (side) {
        const recipientSockets = getRoomRecipientSockets(room);
        const payload = {
          roomId: room.id,
          bySide: side,
          bySessionId: user.sessionId,
          byName: user.name,
          text: clean.slice(0, 100),
          time: Date.now()
        };
        for (const sockId of recipientSockets) {
          io.to(sockId).emit('room_speech_event', payload);
        }
      }
    }
  });

  // 4. NGỒI VÀO 1 TRONG 3 BÀN TRÒN CỐ ĐỊNH (VÀO BÀN RỒI MỚI CHỌN CHẾ ĐỘ AI / 1v1 & CHỦ ĐỀ)
  socket.on('sit_table', ({ tableId }, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user) return cb && cb({ ok: false, msg: 'Bạn chưa nhập tên vào hầm!' });

    const room = rooms[tableId];
    if (!room) return cb && cb({ ok: false, msg: 'Không tìm thấy bàn này!' });

    if (user.roomId && user.roomId !== tableId) {
      removeSessionFromRoom(user.sessionId, 'Chuyển bàn');
    }

    // Đã ngồi ở bàn này sẵn
    const existingSide = getPlayerSide(room, user);
    if (existingSide) {
      room.players[existingSide].disconnected = false;
      room.players[existingSide].character = user.character || sanitizeCharacter();
      user.roomId = room.id;
      cb && cb({ ok: true, room: serializeRoomForSession(room, user.sessionId) });
      broadcastRoom(room);
      broadcastLobby();
      return;
    }

    // Trường hợp 1: Bàn đang trống -> ngồi làm Chủ bàn (P1), mặc định chờ chọn chế độ AI hoặc 1v1
    if (!room.players.p1) {
      resetTableToEmpty(room);
      room.hostSessionId = user.sessionId;
      room.players.p1 = {
        sessionId: user.sessionId,
        name: user.name,
        avatar: user.avatar,
        character: user.character || sanitizeCharacter(),
        isAI: false,
        disconnected: false,
        guessAttempts: 0,
        secret: null
      };
      room.mode = 'pvp';
      room.players.p2 = null;
      room.status = 'waiting';
    } else if (room.mode === 'pvp' && !room.players.p2 && (room.status === 'waiting' || room.status === 'finished')) {
      // Trường hợp 2: Bàn đang có 1 người chế độ 1v1 -> ngồi vào ghế P2 đối diện
      room.players.p2 = {
        sessionId: user.sessionId,
        name: user.name,
        avatar: user.avatar,
        character: user.character || sanitizeCharacter(),
        isAI: false,
        disconnected: false,
        guessAttempts: 0,
        secret: null
      };
      if (room.status === 'finished') room.status = 'waiting';
    } else {
      // Trường hợp 3: Bàn đã đủ 2 người (hoặc đang đấu AI) -> vào đứng xem bàn 3D
      room.spectators[user.sessionId] = {
        sessionId: user.sessionId,
        name: user.name,
        avatar: user.avatar
      };
    }

    user.roomId = room.id;
    cb && cb({ ok: true, room: serializeRoomForSession(room, user.sessionId) });
    broadcastRoom(room);
    broadcastLobby();
  });

  // 5. CHỦ BÀN CHỌN CHẾ ĐỘ (ĐẤU ROBOT AI HOẶC 1v1), CHỦ ĐỀ (BAO GỒM TỰ TẠO) & ĐỘ KHÓ NGAY TRONG BÀN
  socket.on('update_room_mode', ({ mode }, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Bạn chưa ngồi vào bàn!' });
    const room = rooms[user.roomId];
    if (!room || room.hostSessionId !== user.sessionId) {
      return cb && cb({ ok: false, msg: 'Chỉ chủ bàn mới đổi chế độ được!' });
    }
    if (room.status !== 'waiting' && room.status !== 'finished') {
      return cb && cb({ ok: false, msg: 'Chỉ đổi chế độ khi trận đấu chưa bắt đầu hoặc đã kết thúc!' });
    }

    const nextMode = mode === 'pvai' ? 'pvai' : 'pvp';
    if (nextMode === 'pvai') {
      if (room.players.p2 && !room.players.p2.isAI) {
        return cb && cb({ ok: false, msg: 'Đang có người chơi thật ngồi đối diện, không thể bật Robot AI!' });
      }
      room.mode = 'pvai';
      room.players.p2 = createAiSeatPlayer();
      ensureApiTested();
    } else {
      room.mode = 'pvp';
      if (room.players.p2 && room.players.p2.isAI) {
        room.players.p2 = null;
      }
    }

    if (room.status === 'finished') {
      room.status = 'waiting';
      room.topic = { name: '', description: '' };
      room.qaHistory = [];
      room.winnerSide = null;
      room.winReason = '';
      if (room.players.p1) room.players.p1.secret = null;
      if (room.players.p2) room.players.p2.secret = null;
    }

    cb && cb({ ok: true });
    broadcastRoom(room);
    broadcastLobby();
  });

  socket.on('update_topic_pref', ({ topicPref, customTopic, customTopicNote }, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Bạn chưa ngồi vào bàn!' });
    const room = rooms[user.roomId];
    if (!room || room.hostSessionId !== user.sessionId) {
      return cb && cb({ ok: false, msg: 'Chỉ chủ bàn mới đổi chủ đề được!' });
    }

    if (topicPref === 'custom') {
      const cleanTopic = String(customTopic || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      const cleanNote = String(customTopicNote || '').trim().replace(/\s+/g, ' ').slice(0, 180);
      if (cleanTopic.length < 2) {
        return cb && cb({ ok: false, msg: 'Tên chủ đề phải có ít nhất 2 ký tự!' });
      }
      room.topicPref = 'custom';
      room.customTopic = cleanTopic;
      room.customTopicNote = cleanNote;
      ensureApiTested();
      broadcastRoom(room);
      broadcastLobby();
      return cb && cb({ ok: true });
    }

    if (TOPIC_CONFIGS[topicPref]) {
      room.topicPref = topicPref;
      broadcastRoom(room);
      broadcastLobby();
      return cb && cb({ ok: true });
    }

    return cb && cb({ ok: false, msg: 'Chủ đề không hợp lệ!' });
  });

  socket.on('update_difficulty', ({ difficulty }) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return;
    const room = rooms[user.roomId];
    if (!room || room.hostSessionId !== user.sessionId || room.mode !== 'pvai') return;
    if (room.status === 'waiting' || room.status === 'finished') {
      room.difficulty = difficulty === 'hard' ? 'hard' : 'easy';
      broadcastRoom(room);
      broadcastLobby();
    }
  });

  // 6. BẮT ĐẦU TRẬN ĐẤU
  socket.on('start_match', async (_, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Bạn không ngồi ở bàn nào!' });
    const room = rooms[user.roomId];
    if (!room) return cb && cb({ ok: false, msg: 'Bàn không tồn tại!' });

    if (room.hostSessionId !== user.sessionId) {
      return cb && cb({ ok: false, msg: 'Chỉ chủ bàn mới bấm bắt đầu được!' });
    }
    if (!room.players.p1 || !room.players.p2) {
      return cb && cb({ ok: false, msg: 'Cần đủ 2 người ngồi bàn (hoặc chọn Đấu Robot AI) mới bắt đầu được!' });
    }
    if (room.topicPref === 'custom' && (!room.customTopic || room.customTopic.trim().length < 2)) {
      return cb && cb({ ok: false, msg: 'Hãy nhập tên chủ đề riêng trước khi bắt đầu!' });
    }
    if ((room.mode === 'pvai' || room.topicPref === 'custom') && apiStatus.state !== 'ready') {
      ensureApiTested();
      return cb && cb({ ok: false, msg: 'Đang load API, vui lòng chờ xong rồi bấm lại nhé!' });
    }
    if (room.status === 'generating' || room.status === 'playing') {
      return cb && cb({ ok: false, msg: 'Trận đấu đang diễn ra rồi!' });
    }

    if (cb) cb({ ok: true });
    await startMatchInRoom(room);
  });

  // 7. XIN GỢI Ý (1vAI - DỄ)
  socket.on('request_hint', (_, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Không ở trong bàn!' });
    const room = rooms[user.roomId];
    if (!room || room.status !== 'playing') return cb && cb({ ok: false, msg: 'Trận đấu chưa bắt đầu!' });
    if (room.mode !== 'pvai' || room.difficulty !== 'easy') {
      return cb && cb({ ok: false, msg: 'Chế độ Khó đã tắt gợi ý!' });
    }
    if (getPlayerSide(room, user) !== 'p1') {
      return cb && cb({ ok: false, msg: 'Chỉ đấu thủ mới được mở gợi ý!' });
    }

    const facts = room.players.p2?.secret?.facts || [];
    const maxH = Math.min(3, facts.length);
    if (room.hintsRevealed >= maxH) {
      return cb && cb({ ok: false, msg: 'Bạn đã mở hết toàn bộ gợi ý cho ván này rồi!' });
    }

    const hintText = facts[room.hintsRevealed];
    room.hintsRevealed += 1;
    room.qaHistory.push({
      id: Date.now(),
      isHint: true,
      hintIndex: room.hintsRevealed,
      text: hintText,
      time: Date.now()
    });

    if (cb) cb({ ok: true });
    broadcastRoom(room);
  });

  // 8. ĐẶT CÂU HỎI YES/NO (CHỐNG TRẢ LỜI CHỒNG CHÉO KHI API LAG)
  socket.on('ask_question', async ({ text }, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Không ở trong bàn!' });
    const room = rooms[user.roomId];
    if (!room || room.status !== 'playing') return cb && cb({ ok: false, msg: 'Trận đấu chưa bắt đầu!' });
    if (room.judgingGuess || room.aiThinking) return cb && cb({ ok: false, msg: 'Vui lòng chờ một giây...' });

    const side = getPlayerSide(room, user);
    if (!side || room.turnSide !== side || room.turnPhase !== 'asking' || room.pendingQuestion) {
      return cb && cb({ ok: false, msg: 'Chưa tới lượt hỏi của bạn!' });
    }

    const qText = (text || '').trim().slice(0, 200);
    if (qText.length < 2) return cb && cb({ ok: false, msg: 'Hãy nhập câu hỏi rõ ràng hơn nhé!' });

    const myRoundToken = room.roundToken;
    room.actionToken = (room.actionToken || 0) + 1;
    const myActionToken = room.actionToken;
    const qId = Date.now();

    room.pendingQuestion = {
      id: qId,
      bySide: side,
      byName: room.players[side].name,
      text: qText,
      time: qId
    };
    room.turnPhase = 'answering';
    if (cb) cb({ ok: true });
    broadcastRoom(room);

    if (room.mode === 'pvai' && side === 'p1') {
      room.aiThinking = true;
      broadcastRoom(room);

      try {
        const aiRes = await aiOpponentAnswer(room.players.p2.secret, room.topic, qText, room.difficulty);
        if (
          !rooms[room.id] ||
          room.status !== 'playing' ||
          room.roundToken !== myRoundToken ||
          room.actionToken !== myActionToken ||
          !room.pendingQuestion ||
          room.pendingQuestion.id !== qId
        ) return;

        room.aiThinking = false;
        room.qaHistory.push({
          id: qId,
          bySide: 'p1',
          byName: room.players.p1.name,
          question: qText,
          answer: aiRes.answer,
          answerNote: aiRes.note,
          isGuess: false,
          time: Date.now()
        });
        room.pendingQuestion = null;
        room.turnSide = 'p2';
        room.turnPhase = 'asking';
        room.actionToken += 1;
        broadcastRoom(room);
        broadcastLobby();

        triggerAITurn(room);
      } catch (err) {
        if (rooms[room.id] && room.roundToken === myRoundToken && room.actionToken === myActionToken) {
          room.aiThinking = false;
          broadcastRoom(room);
        }
      }
    }
  });

  // 9. TRẢ LỜI 5 MỨC
  socket.on('answer_question', ({ answer, note }, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Không ở trong bàn!' });
    const room = rooms[user.roomId];
    if (!room || room.status !== 'playing' || room.turnPhase !== 'answering' || !room.pendingQuestion) {
      return cb && cb({ ok: false, msg: 'Không có câu hỏi nào đang chờ trả lời!' });
    }

    const mySide = getPlayerSide(room, user);
    const expectedResponder = room.pendingQuestion.bySide === 'p1' ? 'p2' : 'p1';
    if (!mySide || mySide !== expectedResponder) {
      return cb && cb({ ok: false, msg: 'Không phải lượt bạn trả lời!' });
    }

    const validAns = VALID_ANSWERS.includes(answer) ? answer : 'MAYBE';
    room.qaHistory.push({
      id: room.pendingQuestion.id,
      bySide: room.pendingQuestion.bySide,
      byName: room.pendingQuestion.byName,
      question: room.pendingQuestion.text,
      taunt: room.pendingQuestion.taunt || '',
      answer: validAns,
      answerNote: (note || '').trim().slice(0, 100),
      isGuess: false,
      time: Date.now()
    });

    room.pendingQuestion = null;
    room.turnSide = mySide;
    room.turnPhase = 'asking';
    room.actionToken = (room.actionToken || 0) + 1;

    if (cb) cb({ ok: true });
    broadcastRoom(room);
    broadcastLobby();
  });

  // 10. CHỐT ĐOÁN ĐÁP ÁN (VÔ SỐ LẦN — CHỐNG LỆCH LƯỢT KHI API LAG)
  socket.on('submit_guess', async ({ guessText }, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Không ở trong bàn!' });
    const room = rooms[user.roomId];
    if (!room || room.status !== 'playing') return cb && cb({ ok: false, msg: 'Trận đấu chưa bắt đầu!' });
    if (room.judgingGuess || room.aiThinking) return cb && cb({ ok: false, msg: 'Quản trò đang chấm đáp án...' });

    const side = getPlayerSide(room, user);
    if (!side || room.turnSide !== side || room.turnPhase !== 'asking' || room.pendingQuestion) {
      return cb && cb({ ok: false, msg: 'Chỉ được chốt đáp án khi tới lượt của bạn!' });
    }

    const cleanGuess = (guessText || '').trim().slice(0, 100);
    if (!cleanGuess) return cb && cb({ ok: false, msg: 'Hãy nhập tên đáp án bạn muốn đoán!' });

    const targetSide = side === 'p1' ? 'p2' : 'p1';
    const targetSecret = room.players[targetSide].secret;

    const myRoundToken = room.roundToken;
    room.actionToken = (room.actionToken || 0) + 1;
    const myActionToken = room.actionToken;

    room.judgingGuess = true;
    if (cb) cb({ ok: true });
    broadcastRoom(room);

    try {
      room.players[side].guessAttempts = (room.players[side].guessAttempts || 0) + 1;
      const verdict = await judgeGuessWithGameMaster(
        room.players[side].name,
        cleanGuess,
        targetSecret,
        room.topic.name
      );

      if (
        !rooms[room.id] ||
        room.status !== 'playing' ||
        room.roundToken !== myRoundToken ||
        room.actionToken !== myActionToken
      ) return;
      room.judgingGuess = false;

      room.qaHistory.push({
        id: Date.now(),
        bySide: side,
        byName: room.players[side].name,
        question: cleanGuess,
        isGuess: true,
        guessCorrect: verdict.correct,
        judgeAnnouncement: verdict.announcement,
        time: Date.now()
      });

      if (verdict.correct) {
        recordMatchResult(room, side, verdict.announcement);
        return;
      }

      room.turnSide = targetSide;
      room.turnPhase = 'asking';
      room.actionToken += 1;
      broadcastRoom(room);
      broadcastLobby();

      if (room.mode === 'pvai' && room.turnSide === 'p2') {
        triggerAITurn(room);
      }
    } catch (err) {
      console.error('Loi cham dap an:', err.message);
      if (rooms[room.id] && room.roundToken === myRoundToken && room.actionToken === myActionToken) {
        room.judgingGuess = false;
        broadcastRoom(room);
      }
    }
  });

  // 11. CHAT KHÁN ĐÀI TRONG BÀN
  socket.on('spectator_chat', ({ text }) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return;
    const room = rooms[user.roomId];
    if (!room) return;

    const clean = (text || '').trim().slice(0, 160);
    if (!clean) return;

    const isPlayer = Boolean(getPlayerSide(room, user));
    if (isPlayer && room.status === 'playing') return;

    room.spectatorChat.push({
      id: Date.now(),
      name: user.name,
      avatar: user.avatar,
      text: clean,
      time: Date.now()
    });
    if (room.spectatorChat.length > 60) room.spectatorChat.shift();
    broadcastRoom(room);
  });

  // 11B. YÊU CẦU CHƠI LẠI TỪ ĐẦU (CHỌN LẠI CHỦ ĐỀ & NHÂN VẬT)
  socket.on('request_restart', (_, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Không ở trong bàn!' });
    const room = rooms[user.roomId];
    if (!room || room.status !== 'playing') {
      return cb && cb({ ok: false, msg: 'Chỉ yêu cầu chơi lại khi trận đấu đang diễn ra!' });
    }

    const side = getPlayerSide(room, user);
    if (!side) return cb && cb({ ok: false, msg: 'Chỉ đấu thủ mới được yêu cầu chơi lại!' });

    if (room.mode === 'pvai') {
      resetRoomForRestart(room, '🔄 Đã reset ván! Hãy chọn lại chế độ / chủ đề / độ khó rồi bấm Bắt Đầu.');
      return cb && cb({ ok: true, restarted: true });
    }

    if (room.restartRequest && room.restartRequest.bySide !== side) {
      resetRoomForRestart(room, '🔄 Cả 2 bên đã đồng ý chơi lại từ đầu! Chủ bàn hãy chọn lại chủ đề rồi bấm Bắt Đầu.');
      return cb && cb({ ok: true, restarted: true });
    }

    room.restartRequest = {
      bySide: side,
      byName: room.players[side].name,
      time: Date.now()
    };
    broadcastRoom(room);
    return cb && cb({ ok: true, restarted: false });
  });

  socket.on('respond_restart', ({ accept }, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return cb && cb({ ok: false, msg: 'Không ở trong bàn!' });
    const room = rooms[user.roomId];
    if (!room || room.status !== 'playing' || !room.restartRequest) {
      return cb && cb({ ok: false, msg: 'Không có yêu cầu chơi lại nào đang chờ!' });
    }

    const side = getPlayerSide(room, user);
    if (!side) return cb && cb({ ok: false, msg: 'Bạn không phải đấu thủ!' });

    if (room.restartRequest.bySide === side) {
      if (!accept) {
        room.restartRequest = null;
        broadcastRoom(room);
      }
      return cb && cb({ ok: true });
    }

    if (accept) {
      resetRoomForRestart(room, '🔄 Cả 2 bên đã đồng ý chơi lại từ đầu! Chủ bàn hãy chọn lại chủ đề rồi bấm Bắt Đầu.');
    } else {
      const declinerName = room.players[side]?.name || 'Đối thủ';
      room.restartRequest = null;
      room.qaHistory.push({
        id: Date.now(),
        isSystem: true,
        text: `❌ ${declinerName} chưa muốn chơi lại. Trận đấu tiếp tục!`,
        time: Date.now()
      });
      broadcastRoom(room);
    }
    return cb && cb({ ok: true });
  });

  // 11C. QUẢN LÝ LẤY THỐNG KÊ (CHỈ ACC Trungdq)
  socket.on('admin_get_stats', (_, cb) => {
    const user = getUserBySocket(socket.id);
    if (!user || !isAdminUser(user.name)) {
      return cb && cb({ ok: false, msg: 'Không có quyền quản lý!' });
    }
    return cb && cb({ ok: true, stats: getAdminPayload() });
  });

  // 11D. ĐỔI ĐỒ NHÂN VẬT, ĐI/CHẠY 2.5D TRONG HẦM, ĐỘNG TÁC & BONG BÓNG THOẠI TRONG BÀN
  socket.on('update_character', ({ character }) => {
    const user = getUserBySocket(socket.id);
    if (!user) return;
    user.character = sanitizeCharacter(character);
    if (user.roomId && rooms[user.roomId]) {
      const side = getPlayerSide(rooms[user.roomId], user);
      if (side) rooms[user.roomId].players[side].character = user.character;
      broadcastRoom(rooms[user.roomId]);
    }
    broadcastLobby();
  });

  socket.on('lobby_move', ({ x, y, running }) => {
    const user = getUserBySocket(socket.id);
    if (!user || user.roomId) return;
    user.x = Math.max(6, Math.min(94, Number(x) || 50));
    user.y = Math.max(18, Math.min(96, Number(y) || 85));
    io.emit('lobby_player_moved', { id: user.sessionId, x: user.x, y: user.y, running: Boolean(running) });
  });

  socket.on('room_emote', ({ emote }) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return;
    const room = rooms[user.roomId];
    if (!room) return;
    const side = getPlayerSide(room, user);
    if (!side) return;
    const allowed = ['wave', 'fuck', 'heart', 'think', 'laugh'];
    if (!allowed.includes(emote)) return;

    const recipientSockets = getRoomRecipientSockets(room);
    const payload = {
      roomId: room.id,
      bySide: side,
      bySessionId: user.sessionId,
      byName: user.name,
      emote,
      time: Date.now()
    };

    for (const sockId of recipientSockets) {
      io.to(sockId).emit('room_emote_event', payload);
    }
  });

  socket.on('room_speech', ({ text }) => {
    const user = getUserBySocket(socket.id);
    if (!user || !user.roomId) return;
    const room = rooms[user.roomId];
    if (!room) return;
    const side = getPlayerSide(room, user);
    if (!side) return;
    const clean = (text || '').trim().slice(0, 120);
    if (!clean) return;

    const recipientSockets = getRoomRecipientSockets(room);
    const payload = {
      roomId: room.id,
      bySide: side,
      bySessionId: user.sessionId,
      byName: user.name,
      text: clean,
      time: Date.now()
    };

    for (const sockId of recipientSockets) {
      io.to(sockId).emit('room_speech_event', payload);
    }
  });

  // 12. CHỦ ĐỘNG RỜI BÀN (XÓA GHẾ NGAY)
  socket.on('leave_room', () => {
    const user = getUserBySocket(socket.id);
    if (!user) return;
    removeSessionFromRoom(user.sessionId, 'Chủ động rời bàn');
  });

  // 13. NGẮT KẾT NỐI TẠM THỜI -> GIỮ GHẾ 3 PHÚT, KHÔNG ĐỔI NHÂN VẬT
  socket.on('disconnect', () => {
    const sid = socketToSession[socket.id];
    delete socketToSession[socket.id];
    if (!sid) return;

    const user = sessions[sid];
    if (!user || user.socketId !== socket.id) return;

    user.disconnected = true;

    if (user.roomId && rooms[user.roomId]) {
      const room = rooms[user.roomId];
      const side = getPlayerSide(room, user);
      if (side) {
        room.players[side].disconnected = true;
        broadcastRoom(room);
      }
    }
    broadcastLobby();

    if (disconnectTimers[sid]) clearTimeout(disconnectTimers[sid]);
    disconnectTimers[sid] = setTimeout(() => {
      const cur = sessions[sid];
      if (cur && cur.disconnected) {
        removeSessionFromRoom(sid, 'Mất kết nối quá 3 phút');
        delete sessions[sid];
        broadcastLobby();
      }
      delete disconnectTimers[sid];
    }, DISCONNECT_GRACE_MS);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🕵️‍♂️ Game "LÀ ẢI LÀ AI" (v14 - Custom AI Topic, 3 Round Tables, 3D Emotes) đang chạy tại: http://localhost:${PORT}`);
});
