// SPDX-License-Identifier: MIT
// Zero-header-dependency GPU DMA-BUF -> NV12 converter for UnTV.
// Imports QEMU D-Bus ScanoutDMABUF fds via EGL_EXT_image_dma_buf_import_modifiers
// (handling Intel X/Y/CCS tiling & y0_top flip on the GPU), converts to BT.709 NV12
// in two tiny GLES 3.0 passes (Y=R8, UV=RG8), and reads back only 1.5 bytes/pixel.
// Compile: gcc -O3 -shared -fPIC dmabuf_nv12.c -o libdmabuf_nv12.so -ldl

#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef void *EGLDisplay;
typedef void *EGLConfig;
typedef void *EGLContext;
typedef void *EGLSurface;
typedef void *EGLImageKHR;
typedef void *EGLClientBuffer;
typedef unsigned int EGLBoolean;
typedef unsigned int EGLenum;
typedef int32_t EGLint;

typedef unsigned int GLenum;
typedef unsigned int GLuint;
typedef int GLint;
typedef int GLsizei;
typedef char GLchar;
typedef unsigned char GLboolean;
typedef float GLfloat;

#define EGL_NO_DISPLAY ((EGLDisplay)0)
#define EGL_NO_CONTEXT ((EGLContext)0)
#define EGL_NO_SURFACE ((EGLSurface)0)
#define EGL_NO_IMAGE_KHR ((EGLImageKHR)0)
#define EGL_NONE 0x3038
#define EGL_OPENGL_ES_API 0x30A0
#define EGL_CONTEXT_MAJOR_VERSION 0x3098
#define EGL_CONTEXT_MINOR_VERSION 0x30FB
#define EGL_RENDERABLE_TYPE 0x3040
#define EGL_OPENGL_ES3_BIT 0x0040
#define EGL_SURFACE_TYPE 0x3033
#define EGL_PBUFFER_BIT 0x0001
#define EGL_PLATFORM_GBM_KHR 0x31D7
#define EGL_PLATFORM_SURFACELESS_MESA 0x31DD

#define EGL_LINUX_DMA_BUF_EXT 0x3270
#define EGL_WIDTH 0x3057
#define EGL_HEIGHT 0x3056
#define EGL_LINUX_DRM_FOURCC_EXT 0x3271
#define EGL_DMA_BUF_PLANE0_FD_EXT 0x3272
#define EGL_DMA_BUF_PLANE0_OFFSET_EXT 0x3273
#define EGL_DMA_BUF_PLANE0_PITCH_EXT 0x3274
#define EGL_DMA_BUF_PLANE0_MODIFIER_LO_EXT 0x3443
#define EGL_DMA_BUF_PLANE0_MODIFIER_HI_EXT 0x3444
#define DRM_FORMAT_MOD_INVALID 0x00ffffffffffffffULL

#define GL_FALSE 0
#define GL_TRUE 1
#define GL_TRIANGLES 0x0004
#define GL_UNSIGNED_BYTE 0x1401
#define GL_RED 0x1903
#define GL_RG 0x8227
#define GL_R8 0x8229
#define GL_RG8 0x822B
#define GL_TEXTURE_2D 0x0DE1
#define GL_TEXTURE_EXTERNAL_OES 0x8D65
#define GL_TEXTURE0 0x84C0
#define GL_TEXTURE_MIN_FILTER 0x2801
#define GL_TEXTURE_MAG_FILTER 0x2800
#define GL_TEXTURE_WRAP_S 0x2802
#define GL_TEXTURE_WRAP_T 0x2803
#define GL_NEAREST 0x2600
#define GL_LINEAR 0x2601
#define GL_CLAMP_TO_EDGE 0x812F
#define GL_FRAMEBUFFER 0x8D40
#define GL_COLOR_ATTACHMENT0 0x8CE0
#define GL_FRAMEBUFFER_COMPLETE 0x8CD5
#define GL_VERTEX_SHADER 0x8B31
#define GL_FRAGMENT_SHADER 0x8B30
#define GL_COMPILE_STATUS 0x8B81
#define GL_LINK_STATUS 0x8B82
#define GL_PACK_ALIGNMENT 0x0D05

typedef struct {
    void *lib_gbm;
    void *lib_egl;
    void *lib_gles;

    int drm_fd;
    void *gbm_dev;
    EGLDisplay dpy;
    EGLContext ctx;

    // EGL functions
    EGLDisplay (*eglGetPlatformDisplay)(EGLenum, void *, const EGLint *);
    EGLBoolean (*eglInitialize)(EGLDisplay, EGLint *, EGLint *);
    EGLBoolean (*eglBindAPI)(EGLenum);
    EGLBoolean (*eglChooseConfig)(EGLDisplay, const EGLint *, EGLConfig *, EGLint, EGLint *);
    EGLContext (*eglCreateContext)(EGLDisplay, EGLConfig, EGLContext, const EGLint *);
    EGLBoolean (*eglMakeCurrent)(EGLDisplay, EGLSurface, EGLSurface, EGLContext);
    void *(*eglGetProcAddress)(const char *);
    EGLImageKHR (*eglCreateImageKHR)(EGLDisplay, EGLContext, EGLenum, EGLClientBuffer, const EGLint *);
    EGLBoolean (*eglDestroyImageKHR)(EGLDisplay, EGLImageKHR);
    EGLBoolean (*eglDestroyContext)(EGLDisplay, EGLContext);
    EGLBoolean (*eglTerminate)(EGLDisplay);

    // GBM functions
    void *(*gbm_create_device)(int);
    void (*gbm_device_destroy)(void *);

    // GLES functions
    void (*glEGLImageTargetTexture2DOES)(GLenum, EGLImageKHR);
    GLuint (*glCreateShader)(GLenum);
    void (*glShaderSource)(GLuint, GLsizei, const GLchar **, const GLint *);
    void (*glCompileShader)(GLuint);
    void (*glGetShaderiv)(GLuint, GLenum, GLint *);
    void (*glGetShaderInfoLog)(GLuint, GLsizei, GLsizei *, GLchar *);
    GLuint (*glCreateProgram)(void);
    void (*glAttachShader)(GLuint, GLuint);
    void (*glLinkProgram)(GLuint);
    void (*glGetProgramiv)(GLuint, GLenum, GLint *);
    void (*glGetProgramInfoLog)(GLuint, GLsizei, GLsizei *, GLchar *);
    void (*glDeleteShader)(GLuint);
    void (*glDeleteProgram)(GLuint);
    void (*glUseProgram)(GLuint);
    GLint (*glGetUniformLocation)(GLuint, const GLchar *);
    void (*glUniform1i)(GLint, GLint);
    void (*glUniform1f)(GLint, GLfloat);
    void (*glGenTextures)(GLsizei, GLuint *);
    void (*glDeleteTextures)(GLsizei, const GLuint *);
    void (*glActiveTexture)(GLenum);
    void (*glBindTexture)(GLenum, GLuint);
    void (*glTexParameteri)(GLenum, GLenum, GLint);
    void (*glTexImage2D)(GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *);
    void (*glGenFramebuffers)(GLsizei, GLuint *);
    void (*glDeleteFramebuffers)(GLsizei, const GLuint *);
    void (*glBindFramebuffer)(GLenum, GLuint);
    void (*glFramebufferTexture2D)(GLenum, GLenum, GLenum, GLuint, GLint);
    GLenum (*glCheckFramebufferStatus)(GLenum);
    void (*glViewport)(GLint, GLint, GLsizei, GLsizei);
    void (*glDrawArrays)(GLenum, GLint, GLsizei);
    void (*glPixelStorei)(GLenum, GLint);
    void (*glReadPixels)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *);
    void (*glGenVertexArrays)(GLsizei, GLuint *);
    void (*glBindVertexArray)(GLuint);
    void (*glDeleteVertexArrays)(GLsizei, const GLuint *);
    void (*glFinish)(void);
    GLenum (*glGetError)(void);

    GLuint vao;
    GLuint prog_y, prog_uv;
    GLint loc_y_flip, loc_uv_flip;

    // Current imported DMA-BUF scanout
    EGLImageKHR img;
    GLuint src_tex;
    int src_w, src_h;
    int y0_top;

    // Output FBOs (recreated when resolution changes)
    int out_w, out_h;
    GLuint fbo_y, tex_y;
    GLuint fbo_uv, tex_uv;
} DmabufCtx;

static const char *VS_SRC =
    "#version 300 es\n"
    "out vec2 vUV;\n"
    "void main() {\n"
    "  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);\n"
    "  vUV = pos * 0.5 + 0.5;\n"
    "  gl_Position = vec4(pos, 0.0, 1.0);\n"
    "}\n";

// BT.709 limited-range RGB -> Y
static const char *FS_Y_SRC =
    "#version 300 es\n"
    "#extension GL_OES_EGL_image_external_essl3 : require\n"
    "precision mediump float;\n"
    "uniform samplerExternalOES uTex;\n"
    "uniform float uFlip;\n"
    "in vec2 vUV;\n"
    "out float oY;\n"
    "void main() {\n"
    "  vec2 uv = vec2(vUV.x, mix(vUV.y, 1.0 - vUV.y, uFlip));\n"
    "  vec3 rgb = texture(uTex, uv).rgb;\n"
    "  oY = dot(rgb, vec3(0.182586, 0.614231, 0.062007)) + 0.062745;\n"
    "}\n";

// BT.709 limited-range RGB -> UV (bilinearly downsampled 2x2 by GL_LINEAR)
static const char *FS_UV_SRC =
    "#version 300 es\n"
    "#extension GL_OES_EGL_image_external_essl3 : require\n"
    "precision mediump float;\n"
    "uniform samplerExternalOES uTex;\n"
    "uniform float uFlip;\n"
    "in vec2 vUV;\n"
    "out vec2 oUV;\n"
    "void main() {\n"
    "  vec2 uv = vec2(vUV.x, mix(vUV.y, 1.0 - vUV.y, uFlip));\n"
    "  vec3 rgb = texture(uTex, uv).rgb;\n"
    "  float u = dot(rgb, vec3(-0.100644, -0.338572, 0.439216)) + 0.501961;\n"
    "  float v = dot(rgb, vec3( 0.439216, -0.398942, -0.040274)) + 0.501961;\n"
    "  oUV = vec2(u, v);\n"
    "}\n";

static GLuint compile_shader(DmabufCtx *c, GLenum type, const char *src) {
    GLuint s = c->glCreateShader(type);
    c->glShaderSource(s, 1, &src, NULL);
    c->glCompileShader(s);
    GLint ok = 0;
    c->glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[512];
        c->glGetShaderInfoLog(s, sizeof(log), NULL, log);
        fprintf(stderr, "[dmabuf_nv12] shader compile error: %s\n", log);
        c->glDeleteShader(s);
        return 0;
    }
    return s;
}

static GLuint build_program(DmabufCtx *c, const char *fs_src) {
    GLuint vs = compile_shader(c, GL_VERTEX_SHADER, VS_SRC);
    GLuint fs = compile_shader(c, GL_FRAGMENT_SHADER, fs_src);
    if (!vs || !fs) return 0;
    GLuint p = c->glCreateProgram();
    c->glAttachShader(p, vs);
    c->glAttachShader(p, fs);
    c->glLinkProgram(p);
    c->glDeleteShader(vs);
    c->glDeleteShader(fs);
    GLint ok = 0;
    c->glGetProgramiv(p, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512];
        c->glGetProgramInfoLog(p, sizeof(log), NULL, log);
        fprintf(stderr, "[dmabuf_nv12] program link error: %s\n", log);
        c->glDeleteProgram(p);
        return 0;
    }
    return p;
}

static int ensure_fbos(DmabufCtx *c, int w, int h) {
    if (c->out_w == w && c->out_h == h && c->fbo_y && c->fbo_uv) return 0;
    if (c->fbo_y) { c->glDeleteFramebuffers(1, &c->fbo_y); c->fbo_y = 0; }
    if (c->tex_y) { c->glDeleteTextures(1, &c->tex_y); c->tex_y = 0; }
    if (c->fbo_uv) { c->glDeleteFramebuffers(1, &c->fbo_uv); c->fbo_uv = 0; }
    if (c->tex_uv) { c->glDeleteTextures(1, &c->tex_uv); c->tex_uv = 0; }

    c->glGenTextures(1, &c->tex_y);
    c->glBindTexture(GL_TEXTURE_2D, c->tex_y);
    c->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    c->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    c->glTexImage2D(GL_TEXTURE_2D, 0, GL_R8, w, h, 0, GL_RED, GL_UNSIGNED_BYTE, NULL);
    c->glGenFramebuffers(1, &c->fbo_y);
    c->glBindFramebuffer(GL_FRAMEBUFFER, c->fbo_y);
    c->glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, c->tex_y, 0);
    if (c->glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
        fprintf(stderr, "[dmabuf_nv12] Y FBO incomplete\n");
        return -1;
    }

    c->glGenTextures(1, &c->tex_uv);
    c->glBindTexture(GL_TEXTURE_2D, c->tex_uv);
    c->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    c->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    c->glTexImage2D(GL_TEXTURE_2D, 0, GL_RG8, w / 2, h / 2, 0, GL_RG, GL_UNSIGNED_BYTE, NULL);
    c->glGenFramebuffers(1, &c->fbo_uv);
    c->glBindFramebuffer(GL_FRAMEBUFFER, c->fbo_uv);
    c->glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, c->tex_uv, 0);
    if (c->glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
        fprintf(stderr, "[dmabuf_nv12] UV FBO incomplete\n");
        return -1;
    }

    c->out_w = w;
    c->out_h = h;
    return 0;
}

void *dmabuf_init(const char *rendernode) {
    DmabufCtx *c = calloc(1, sizeof(DmabufCtx));
    if (!c) return NULL;
    c->drm_fd = -1;

    c->lib_gbm = dlopen("libgbm.so.1", RTLD_LAZY);
    c->lib_egl = dlopen("libEGL.so.1", RTLD_LAZY);
    c->lib_gles = dlopen("libGLESv2.so.2", RTLD_LAZY);
    if (!c->lib_egl || !c->lib_gles) {
        fprintf(stderr, "[dmabuf_nv12] failed to dlopen EGL/GLES\n");
        free(c);
        return NULL;
    }

#define LOAD(lib, fn) do { c->fn = dlsym(lib, #fn); if (!c->fn) { fprintf(stderr, "[dmabuf_nv12] missing symbol %s\n", #fn); free(c); return NULL; } } while(0)
    LOAD(c->lib_egl, eglInitialize);
    LOAD(c->lib_egl, eglBindAPI);
    LOAD(c->lib_egl, eglChooseConfig);
    LOAD(c->lib_egl, eglCreateContext);
    LOAD(c->lib_egl, eglMakeCurrent);
    LOAD(c->lib_egl, eglGetProcAddress);
    LOAD(c->lib_egl, eglDestroyContext);
    LOAD(c->lib_egl, eglTerminate);

    c->eglGetPlatformDisplay = dlsym(c->lib_egl, "eglGetPlatformDisplay");
    if (!c->eglGetPlatformDisplay)
        c->eglGetPlatformDisplay = c->eglGetProcAddress("eglGetPlatformDisplayEXT");
    c->eglCreateImageKHR = c->eglGetProcAddress("eglCreateImageKHR");
    c->eglDestroyImageKHR = c->eglGetProcAddress("eglDestroyImageKHR");
    c->glEGLImageTargetTexture2DOES = c->eglGetProcAddress("glEGLImageTargetTexture2DOES");

    LOAD(c->lib_gles, glCreateShader);
    LOAD(c->lib_gles, glShaderSource);
    LOAD(c->lib_gles, glCompileShader);
    LOAD(c->lib_gles, glGetShaderiv);
    LOAD(c->lib_gles, glGetShaderInfoLog);
    LOAD(c->lib_gles, glCreateProgram);
    LOAD(c->lib_gles, glAttachShader);
    LOAD(c->lib_gles, glLinkProgram);
    LOAD(c->lib_gles, glGetProgramiv);
    LOAD(c->lib_gles, glGetProgramInfoLog);
    LOAD(c->lib_gles, glDeleteShader);
    LOAD(c->lib_gles, glDeleteProgram);
    LOAD(c->lib_gles, glUseProgram);
    LOAD(c->lib_gles, glGetUniformLocation);
    LOAD(c->lib_gles, glUniform1i);
    LOAD(c->lib_gles, glUniform1f);
    LOAD(c->lib_gles, glGenTextures);
    LOAD(c->lib_gles, glDeleteTextures);
    LOAD(c->lib_gles, glActiveTexture);
    LOAD(c->lib_gles, glBindTexture);
    LOAD(c->lib_gles, glTexParameteri);
    LOAD(c->lib_gles, glTexImage2D);
    LOAD(c->lib_gles, glGenFramebuffers);
    LOAD(c->lib_gles, glDeleteFramebuffers);
    LOAD(c->lib_gles, glBindFramebuffer);
    LOAD(c->lib_gles, glFramebufferTexture2D);
    LOAD(c->lib_gles, glCheckFramebufferStatus);
    LOAD(c->lib_gles, glViewport);
    LOAD(c->lib_gles, glDrawArrays);
    LOAD(c->lib_gles, glPixelStorei);
    LOAD(c->lib_gles, glReadPixels);
    LOAD(c->lib_gles, glGenVertexArrays);
    LOAD(c->lib_gles, glBindVertexArray);
    LOAD(c->lib_gles, glDeleteVertexArrays);
    LOAD(c->lib_gles, glFinish);
    LOAD(c->lib_gles, glGetError);
#undef LOAD

    if (!c->eglGetPlatformDisplay || !c->eglCreateImageKHR || !c->glEGLImageTargetTexture2DOES) {
        fprintf(stderr, "[dmabuf_nv12] missing EGL DMA-BUF extensions\n");
        free(c);
        return NULL;
    }

    if (c->lib_gbm && rendernode && rendernode[0]) {
        c->gbm_create_device = dlsym(c->lib_gbm, "gbm_create_device");
        c->gbm_device_destroy = dlsym(c->lib_gbm, "gbm_device_destroy");
        c->drm_fd = open(rendernode, O_RDWR | O_CLOEXEC);
        if (c->drm_fd >= 0 && c->gbm_create_device) {
            c->gbm_dev = c->gbm_create_device(c->drm_fd);
            if (c->gbm_dev) {
                c->dpy = c->eglGetPlatformDisplay(EGL_PLATFORM_GBM_KHR, c->gbm_dev, NULL);
            }
        }
    }
    if (c->dpy == EGL_NO_DISPLAY) {
        c->dpy = c->eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, NULL, NULL);
    }
    if (c->dpy == EGL_NO_DISPLAY || !c->eglInitialize(c->dpy, NULL, NULL)) {
        fprintf(stderr, "[dmabuf_nv12] eglInitialize failed\n");
        free(c);
        return NULL;
    }

    c->eglBindAPI(EGL_OPENGL_ES_API);
    EGLint cfg_attr[] = { EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_NONE };
    EGLConfig cfg = NULL;
    EGLint ncfg = 0;
    c->eglChooseConfig(c->dpy, cfg_attr, &cfg, 1, &ncfg);
    EGLint ctx_attr[] = { EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE };
    c->ctx = c->eglCreateContext(c->dpy, cfg, EGL_NO_CONTEXT, ctx_attr);
    if (c->ctx == EGL_NO_CONTEXT || !c->eglMakeCurrent(c->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, c->ctx)) {
        fprintf(stderr, "[dmabuf_nv12] eglCreateContext/MakeCurrent failed\n");
        free(c);
        return NULL;
    }

    c->prog_y = build_program(c, FS_Y_SRC);
    c->prog_uv = build_program(c, FS_UV_SRC);
    if (!c->prog_y || !c->prog_uv) {
        free(c);
        return NULL;
    }
    c->loc_y_flip = c->glGetUniformLocation(c->prog_y, "uFlip");
    c->loc_uv_flip = c->glGetUniformLocation(c->prog_uv, "uFlip");
    c->glUseProgram(c->prog_y);
    c->glUniform1i(c->glGetUniformLocation(c->prog_y, "uTex"), 0);
    c->glUseProgram(c->prog_uv);
    c->glUniform1i(c->glGetUniformLocation(c->prog_uv, "uTex"), 0);

    c->glGenVertexArrays(1, &c->vao);
    c->glGenTextures(1, &c->src_tex);
    c->glPixelStorei(GL_PACK_ALIGNMENT, 1);

    return c;
}

int dmabuf_set_scanout(void *handle, int fd, int w, int h, int stride, uint32_t fourcc, uint64_t modifier, int y0_top) {
    DmabufCtx *c = (DmabufCtx *)handle;
    if (!c) return -1;
    c->eglMakeCurrent(c->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, c->ctx);

    if (c->img != EGL_NO_IMAGE_KHR) {
        c->eglDestroyImageKHR(c->dpy, c->img);
        c->img = EGL_NO_IMAGE_KHR;
    }

    EGLint attribs[24];
    int i = 0;
    attribs[i++] = EGL_WIDTH; attribs[i++] = w;
    attribs[i++] = EGL_HEIGHT; attribs[i++] = h;
    attribs[i++] = EGL_LINUX_DRM_FOURCC_EXT; attribs[i++] = (EGLint)fourcc;
    attribs[i++] = EGL_DMA_BUF_PLANE0_FD_EXT; attribs[i++] = fd;
    attribs[i++] = EGL_DMA_BUF_PLANE0_OFFSET_EXT; attribs[i++] = 0;
    attribs[i++] = EGL_DMA_BUF_PLANE0_PITCH_EXT; attribs[i++] = stride;
    if (modifier != DRM_FORMAT_MOD_INVALID) {
        attribs[i++] = EGL_DMA_BUF_PLANE0_MODIFIER_LO_EXT; attribs[i++] = (EGLint)(modifier & 0xffffffffULL);
        attribs[i++] = EGL_DMA_BUF_PLANE0_MODIFIER_HI_EXT; attribs[i++] = (EGLint)(modifier >> 32);
    }
    attribs[i++] = EGL_NONE;

    c->img = c->eglCreateImageKHR(c->dpy, EGL_NO_CONTEXT, EGL_LINUX_DMA_BUF_EXT, NULL, attribs);
    if (c->img == EGL_NO_IMAGE_KHR) {
        fprintf(stderr, "[dmabuf_nv12] eglCreateImageKHR failed for %dx%d fourcc=0x%x mod=0x%llx\n",
                w, h, fourcc, (unsigned long long)modifier);
        return -1;
    }

    c->glActiveTexture(GL_TEXTURE0);
    c->glBindTexture(GL_TEXTURE_EXTERNAL_OES, c->src_tex);
    c->glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    c->glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    c->glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    c->glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    c->glEGLImageTargetTexture2DOES(GL_TEXTURE_EXTERNAL_OES, c->img);

    c->src_w = w;
    c->src_h = h;
    c->y0_top = y0_top ? 1 : 0;

    // Output must be even dimensions for NV12
    int ow = w & ~1;
    int oh = h & ~1;
    return ensure_fbos(c, ow, oh);
}

int dmabuf_read_nv12(void *handle, uint8_t *out_buf) {
    DmabufCtx *c = (DmabufCtx *)handle;
    if (!c || c->img == EGL_NO_IMAGE_KHR || !c->fbo_y) return -1;
    c->eglMakeCurrent(c->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, c->ctx);

    int w = c->out_w, h = c->out_h;
    // glReadPixels reads row 0 = bottom of FBO (vUV.y = 0).
    // In QEMU virgl (y0_top == 0), EGL external texture already maps vUV.y=0 to top of screen -> flip=0.
    // When y0_top == 1, row 0 is top of texture so flip vertically -> flip=1.
    float flip = c->y0_top ? 1.0f : 0.0f;

    c->glBindVertexArray(c->vao);
    c->glActiveTexture(GL_TEXTURE0);
    c->glBindTexture(GL_TEXTURE_EXTERNAL_OES, c->src_tex);

    // Pass 1: Y plane (W x H)
    c->glBindFramebuffer(GL_FRAMEBUFFER, c->fbo_y);
    c->glViewport(0, 0, w, h);
    c->glUseProgram(c->prog_y);
    c->glUniform1f(c->loc_y_flip, flip);
    c->glDrawArrays(GL_TRIANGLES, 0, 3);
    c->glReadPixels(0, 0, w, h, GL_RED, GL_UNSIGNED_BYTE, out_buf);

    // Pass 2: UV plane (W/2 x H/2)
    c->glBindFramebuffer(GL_FRAMEBUFFER, c->fbo_uv);
    c->glViewport(0, 0, w / 2, h / 2);
    c->glUseProgram(c->prog_uv);
    c->glUniform1f(c->loc_uv_flip, flip);
    c->glDrawArrays(GL_TRIANGLES, 0, 3);
    c->glReadPixels(0, 0, w / 2, h / 2, GL_RG, GL_UNSIGNED_BYTE, out_buf + (size_t)w * (size_t)h);

    return (w * h * 3) / 2;
}

void dmabuf_destroy(void *handle) {
    DmabufCtx *c = (DmabufCtx *)handle;
    if (!c) return;
    if (c->dpy && c->ctx) {
        c->eglMakeCurrent(c->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, c->ctx);
        if (c->img != EGL_NO_IMAGE_KHR) c->eglDestroyImageKHR(c->dpy, c->img);
        if (c->fbo_y) c->glDeleteFramebuffers(1, &c->fbo_y);
        if (c->tex_y) c->glDeleteTextures(1, &c->tex_y);
        if (c->fbo_uv) c->glDeleteFramebuffers(1, &c->fbo_uv);
        if (c->tex_uv) c->glDeleteTextures(1, &c->tex_uv);
        if (c->src_tex) c->glDeleteTextures(1, &c->src_tex);
        if (c->vao) c->glDeleteVertexArrays(1, &c->vao);
        if (c->prog_y) c->glDeleteProgram(c->prog_y);
        if (c->prog_uv) c->glDeleteProgram(c->prog_uv);
        c->eglMakeCurrent(c->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        c->eglDestroyContext(c->dpy, c->ctx);
        c->eglTerminate(c->dpy);
    }
    if (c->gbm_dev && c->gbm_device_destroy) c->gbm_device_destroy(c->gbm_dev);
    if (c->drm_fd >= 0) close(c->drm_fd);
    if (c->lib_gles) dlclose(c->lib_gles);
    if (c->lib_egl) dlclose(c->lib_egl);
    if (c->lib_gbm) dlclose(c->lib_gbm);
    free(c);
}
