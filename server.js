require('dotenv').config();
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 9000;

// 미들웨어 설정
app.use(helmet({
  // Flutter web(다른 포트)에서 /api/qa/images 로드 가능하도록
  crossOriginResourcePolicy: { policy: 'cross-origin' },
})); // 보안 헤더
app.use(compression()); // gzip — JSON 응답 전송량 감소
app.use(cors()); // CORS 설정
app.use(morgan('dev')); // 로깅
// 문의 첨부(base64) 등 — 기본 100kb면 업로드 본문이 잘림
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' })); // URL 인코딩
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// 기본 라우트
app.get('/', (req, res) => { 
  res.json({ 
    message: 'Bomiora Backend API',
    version: '1.0.0',
    status: 'running'
  });
});

// API 라우트
const userController = require('./src/modules/auth/controllers/UserController');

app.get('/api/test', (req, res) => userController.test(req, res));
app.get('/api/users', (req, res) => userController.getAllUsers(req, res));

// 인증 모듈 라우트
app.use('/api/auth', require('./src/modules/auth/routes/authRoutes'));
app.use('/api/user', require('./src/modules/auth/routes/userRoutes'));
app.use('/api/user', require('./src/modules/user/notification/routes/notificationRoutes'));

// 건강 대시보드 — app.get 직접 등록 (router mount 누락/배포 누락 진단용)
let healthDashboardMounted = false;
const healthDashboardRoutePath = path.join(
  __dirname,
  'src/modules/health/dashboard/routes/healthDashboardRoutes.js'
);
const healthDashboardFileExists = require('fs').existsSync(healthDashboardRoutePath);
try {
  const healthDashboardController = require('./src/modules/health/dashboard/controllers/HealthDashboardController');
  // exact path (trailing slash 유무 모두)
  app.get('/api/health/dashboard', (req, res) => healthDashboardController.getDashboard(req, res));
  app.get('/api/health/dashboard/', (req, res) => healthDashboardController.getDashboard(req, res));
  // 배포 확인용 ping (DB 없음)
  app.get('/api/health/dashboard/ping', (req, res) => {
    res.json({
      success: true,
      route: '/api/health/dashboard',
      mounted: true,
      fileExists: healthDashboardFileExists,
      cwd: process.cwd(),
      __dirname,
      pid: process.pid,
      time: new Date().toISOString(),
    });
  });
  healthDashboardMounted = true;
  console.log('[Boot] /api/health/dashboard mounted', {
    fileExists: healthDashboardFileExists,
    path: healthDashboardRoutePath,
  });
} catch (e) {
  console.error('[Boot] /api/health/dashboard MOUNT FAILED:', e?.message || e);
  console.error(e?.stack || e);
  app.get('/api/health/dashboard', (req, res) => {
    res.status(503).json({
      success: false,
      message: 'dashboard 라우트 로드 실패',
      error: String(e?.message || e),
      fileExists: healthDashboardFileExists,
      path: healthDashboardRoutePath,
    });
  });
}

app.use('/api/health/weight', require('./src/modules/health/weight/routes/weightRoutes'));
app.use('/api/health/health-goal', require('./src/modules/health/health_goal/routes/healthGoalRoutes'));
app.use('/api/health/blood-sugar', require('./src/modules/health/blood_sugar/routes/bloodSugarRoutes'));
app.use('/api/health/blood-pressure', require('./src/modules/health/blood_pressure/routes/bloodPressureRoutes'));
app.use('/api/health/heart-rate', require('./src/modules/health/heart_rate/routes/heartRateRoutes'));
app.use('/api/health/menstrual-cycle', require('./src/modules/health/menstrual_cycle/routes/menstrualCycleRoutes'));
app.use('/api/health/sync', require('./src/modules/health/sync/routes/healthSyncRoutes'));
app.use('/api/steps', require('./src/modules/health/steps/routes/stepsRoutes'));
app.use('/api/health/food', require('./src/modules/health/food/routes/foodRoutes'));
app.use('/api/qa', require('./src/modules/user/qa/routes/qaRoutes'));
app.use('/api/user/address', require('./src/modules/user/address/routes/addressRoutes'));
app.use('/api/user/addresses', require('./src/modules/user/address/routes/addressRoutes'));
app.use('/api/user', require('./src/modules/user/point/routes/pointRoutes'));
app.use('/api/user', require('./src/modules/user/coupon/routes/couponRoutes'));
app.use('/api/healthprofile', require('./src/modules/user/healthprofile/routes/healthProfileRoutes'));
app.use('/api/user/reviews', require('./src/modules/user/review/routes/reviewRoutes'));
app.use('/api/orders', require('./src/modules/user/delivery/routes/orderRoutes'));
// 레거시/호환 경로 지원
app.use('/api/user/orders', require('./src/modules/user/delivery/routes/orderRoutes'));
app.use('/api/products', require('./src/modules/shopping/product/routes/productRoutes'));
app.use('/api/wish', require('./src/modules/shopping/wish/routes/wishRoutes'));
app.use('/api/recent-view', require('./src/modules/shopping/recent_view/routes/recentViewRoutes'));
app.use('/api/event', require('./src/modules/shopping/event/routes/eventRoutes'));
app.use('/api/main/banners', require('./src/modules/home/banner/routes/bannerRoutes'));
app.use('/api/announcement', require('./src/modules/community/announcement/routes/announcementRoutes'));
app.use('/api/faq', require('./src/modules/community/faq/routes/faqRoutes'));
app.use('/api/content', require('./src/modules/content/routes/contentRoutes'));
app.use('/api/search', require('./src/modules/search/routes/searchRoutes'));
app.use('/api/reserve', require('./src/modules/reserve/routes/reserveRoutes'));
app.use('/api/cart', require('./src/modules/shopping/cart/routes/cartRoutes'));
app.use('/api/kcp-pay', require('./src/modules/shopping/kcp_pay/routes/kcpPayRoutes'));
app.use('/api/proxy', require('./src/modules/common/imageProxy/routes/imageProxyRoutes'));
app.use('/api/shop', require('./src/modules/common/shopdefault/routes/shopDefaultRoutes'));
app.use('/api/config', require('./src/modules/config/routes/configRoutes'));
app.use('/api/address', require('./src/modules/common/address/routes/addressSearchRoutes'));
app.use('/api/client-failure-log', require('./src/modules/common/client_log/routes/clientFailureLogRoutes'));
app.use('/api/get-category', require('./src/modules/common/get_category/routes/getCategoryRoutes'));
app.use('/api/get_category', require('./src/modules/common/get_category/routes/getCategoryRoutes'));

// 내부 연동 (PHP 관리자 → FCM, 공개 목록 캐시 삭제)
app.use('/api/internal', require('./src/modules/internal/notify/routes/internalNotifyRoutes'));
app.use('/api/internal', require('./src/modules/internal/cache/routes/internalCacheRoutes'));

// 브라우저 기본 favicon 요청으로 콘솔에 404가 쌓이지 않도록
app.get('/favicon.ico', (req, res) => {
  res.status(204).end();
});

// 404 핸들러
app.use((req, res) => {
  const url = req.originalUrl || req.url || '';
  if (url.includes('/api/health/dashboard') || url.includes('/api/health/')) {
    console.error('[404-DEBUG]', {
      method: req.method,
      url,
      path: req.path,
      dashboardMounted: healthDashboardMounted,
      dashboardFileExists: healthDashboardFileExists,
      cwd: process.cwd(),
      __dirname,
      pid: process.pid,
    });
  }
  res.status(404).json({
    error: 'Not Found',
    message: '요청하신 리소스를 찾을 수 없습니다.',
    debug:
      url.includes('dashboard')
        ? {
            dashboardMounted: healthDashboardMounted,
            dashboardFileExists: healthDashboardFileExists,
            pid: process.pid,
          }
        : undefined,
  });
});

// 에러 핸들러
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({
    error: 'Internal Server Error',
    message: process.env.NODE_ENV === 'development' ? err.message : '서버 오류가 발생했습니다.'
  });
});

// Firebase Admin (FCM 발송)
try {
  require('./config/firebaseAdmin').initFirebaseAdmin();
} catch (e) {
  console.warn('[FCM] Admin SDK 초기화 스킵:', e.message);
}

// 서버 시작
app.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
  console.log(`📝 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(
    `[Boot] healthDashboardMounted=${healthDashboardMounted} fileExists=${healthDashboardFileExists} pid=${process.pid}`
  );

  // 홈 배너·신상품 캐시 선적재 (첫 요청 1초대 방지)
  try {
    const productController = require('./src/modules/shopping/product/controllers/ProductController');
    const bannerController = require('./src/modules/home/banner/controllers/BannerController');
    const eventController = require('./src/modules/shopping/event/controllers/EventController');
    const announcementController = require('./src/modules/community/announcement/controllers/AnnouncementController');
    Promise.all([
      productController.warmHomeProductCaches(),
      bannerController.warmMainBanners(),
      eventController.warmPublicCaches(),
      announcementController.warmPublicCaches(),
    ]).catch((e) => {
      console.warn('[HomeWarm] 스킵:', e.message);
    });
  } catch (e) {
    console.warn('[HomeWarm] 스킵:', e.message);
  }

  // 쿠폰 만료 하루 전 푸시 (매일 KST 08:00)
  try {
    require('./src/modules/internal/jobs/CouponExpiryScheduler').startCouponExpiryScheduler();
  } catch (e) {
    console.warn('[CouponExpiryScheduler] 시작 스킵:', e.message);
  }

  // 배송중 후 리뷰 요청 푸시 (매일 KST 08:00)
  try {
    require('./src/modules/internal/jobs/ReviewRequestScheduler').startReviewRequestScheduler();
  } catch (e) {
    console.warn('[ReviewRequestScheduler] 시작 스킵:', e.message);
  }

  // 배송중 +3일(auto_confirm_at) 경과 시 자동 수령확정 + 포인트 (매일 KST 08:00)
  try {
    require('./src/modules/internal/jobs/AutoConfirmScheduler').startAutoConfirmScheduler();
  } catch (e) {
    console.warn('[AutoConfirmScheduler] 시작 스킵:', e.message);
  }

  // 가상계좌 입금기한 초과 결제대기 주문 자동 취소 (매일 KST 00:30, 12:30)
  try {
    require('./src/modules/internal/jobs/DepositExpiryScheduler').startDepositExpiryScheduler();
  } catch (e) {
    console.warn('[DepositExpiryScheduler] 시작 스킵:', e.message);
  }

  // 앱 필수 테이블·컬럼 먼저 보장 (본서버 스키마 갭 보정)
  const runBootSchema = async () => {
    try {
      await require('./src/utils/ensureAppSchema').ensureAppSchema();
    } catch (e) {
      console.warn('[SchemaEnsure] ensureAppSchema 스킵:', e.message);
    }

    try {
      await require('./src/modules/user/coupon/repositories/CouponRepository')
        .ensureCancelRestoredColumn();
    } catch (e) {
      console.warn('[SchemaEnsure] cp_cancel_restored 스킵:', e.message);
    }

    try {
      await require('./src/utils/ensureSupplyDepoptSchema').ensureSupplyDepoptSchema();
    } catch (e) {
      console.warn('[SchemaEnsure] supply/depopt 스킵:', e.message);
    }

    try {
      await require('./database/ensure_member_refund_index').ensureMemberRefundIndex();
    } catch (e) {
      console.warn('[RefundIndex] 스킵:', e.message);
    }

    try {
      await require('./database/ensure_review_member_index').ensureReviewMemberIndex();
    } catch (e) {
      console.warn('[ReviewIndex] 스킵:', e.message);
    }

    try {
      await require('./database/ensure_list_indexes').ensureListIndexes();
    } catch (e) {
      console.warn('[ListIndex] 스킵:', e.message);
    }
  };

  runBootSchema().catch((e) => console.warn('[SchemaEnsure] boot 실패:', e.message));
});

module.exports = app;
