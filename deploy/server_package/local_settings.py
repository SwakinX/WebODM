# ==========================================================================
#  WebODM 服务端便携包 - 运行时配置（deploy 后生效，勿手改端口，改 scripts\webodm.config.json）
#  读取包根 scripts\webodm.config.json（deploy.ps1 生成），缺省值可直接空跑。
#  结构参考官方 WebODM-Desktop 启动器的同名文件（whitenoise/GeoDjango DLL 路径等）。
# ==========================================================================
import os
import json

_BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))      # <pkg>\webodm
_PKG_ROOT = os.path.dirname(_BASE_DIR)                                        # <pkg>
_CFG_FILE = os.path.join(_PKG_ROOT, 'scripts', 'webodm.config.json')

_cfg = {
    'webPort': 8000,
    'pgPort': 5432,
    'redisPort': 6379,
    'redisPassword': '',
    'dbName': 'webodm_dev',
}
if os.path.exists(_CFG_FILE):
    try:
        # deploy.ps1 用 PowerShell 写出，可能带 UTF-8 BOM，必须用 utf-8-sig 读
        with open(_CFG_FILE, encoding='utf-8-sig') as f:
            _cfg.update(json.loads(f.read()))
    except Exception:
        pass

DEBUG = False
FORCE_MEDIA_STATICFILES = True   # waitress 无 nginx，media/CACHE 与 media/settings 由 Django 直接服务

# 内网部署默认全中文（LOCALE_PATHS 里已有编译好的 zh_Hans 目录；用户仍可在 UI 里改语言）
LANGUAGE_CODE = 'zh-hans'

DATABASES = {
    'default': {
        'ENGINE': 'django.contrib.gis.db.backends.postgis',
        'NAME': _cfg['dbName'],
        'USER': 'postgres',
        'PASSWORD': 'postgres',   # 本地 trust 认证，密码仅为占位
        'HOST': '127.0.0.1',
        'PORT': str(_cfg['pgPort']),
    }
}

_redis_url = 'redis://:%s@127.0.0.1:%s/0' % (_cfg['redisPassword'], _cfg['redisPort'])
CELERY_BROKER_URL = _redis_url
CELERY_RESULT_BACKEND = _redis_url

CACHES = {
    "default": {
        "BACKEND": "django_redis.cache.RedisCache",
        "LOCATION": _redis_url,
        "OPTIONS": {
            "CLIENT_CLASS": "django_redis.client.DefaultClient",
        }
    }
}

# GeoDjango 在 Windows 上必须显式指 GDAL/GEOS DLL（python39 自带 GDAL 3.3.3 wheel）
GDAL_LIBRARY_PATH = os.path.join(_PKG_ROOT, 'python39', 'Lib', 'site-packages', 'osgeo', 'gdal303')
GEOS_LIBRARY_PATH = os.path.join(_PKG_ROOT, 'python39', 'Lib', 'site-packages', 'osgeo', 'geos_c')

# whitenoise：waitress 模式下由 Django 直接服务 /static/（官方 Desktop 同款做法）
MIDDLEWARE = [
    'corsheaders.middleware.CorsMiddleware',
    'django.middleware.security.SecurityMiddleware',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.locale.LocaleMiddleware',

    'whitenoise.middleware.WhiteNoiseMiddleware',
]

# 媒体库放包根 data\media（升级换 webodm 目录不丢数据，与 Desktop 版布局一致）
MEDIA_ROOT = os.path.join(_PKG_ROOT, 'data', 'media')
MEDIA_TMP = os.path.join(MEDIA_ROOT, 'tmp')
FILE_UPLOAD_TEMP_DIR = MEDIA_TMP

TEMPLATES = [
    {
        'BACKEND': 'django.template.backends.django.DjangoTemplates',
        'DIRS': [
            os.path.join(_BASE_DIR, 'app', 'templates'),
            os.path.join(_BASE_DIR, 'app', 'templates', 'app'),
            _BASE_DIR,
            MEDIA_ROOT,
        ],
        'APP_DIRS': True,
        'OPTIONS': {
            'context_processors': [
                'django.template.context_processors.debug',
                'django.template.context_processors.request',
                'django.contrib.auth.context_processors.auth',
                'django.contrib.messages.context_processors.messages',
                'app.contexts.settings.load',
            ],
        },
    },
]

# ---- CGCS2000 export (3-degree GK, zone-prefixed easting) ----
# Output root is configurable: edit this line, set WO_CGCS2000_EXPORT_DIR,
# or pass --out to the export_cgcs2000 management command.
CGCS2000_EXPORT_DIR = os.path.join(_PKG_ROOT, 'cgcs2000_export')
