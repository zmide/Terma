<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

type ReleaseAsset = { name: string; size?: number; digest?: string }
type ReleaseInfo = { tag_name: string; name?: string; published_at?: string; assets?: ReleaseAsset[] }

const repository = 'zmide/Terma'
const fallbackTag = 'v1.8.6'
const channel = ref<'accelerated' | 'direct'>('accelerated')
const platform = ref<'windows' | 'macos' | 'linux' | 'fnos' | 'android'>('windows')
const architecture = ref<'x64' | 'arm64'>('x64')
const release = ref<ReleaseInfo>({ tag_name: fallbackTag, assets: [] })
const loading = ref(true)
const error = ref('')

const platformOptions = [
  { value: 'windows', label: 'Windows' },
  { value: 'macos', label: 'macOS' },
  { value: 'linux', label: 'Linux' },
  { value: 'fnos', label: '飞牛 fnOS' },
  { value: 'android', label: 'Android' },
] as const

const definitions = computed(() => {
  if (platform.value === 'android') {
    return [
      { key: 'apk', label: '安装包（arm64）', extension: 'apk', filename: `Terma-${version.value}-android-arm64.apk` },
    ]
  }
  if (platform.value === 'windows') {
    return [
      { key: 'installer', label: '安装版', extension: 'exe', filename: `Terma-${version.value}-windows-x64-installer.exe` },
      { key: 'portable', label: '便携版', extension: 'exe', filename: `Terma-${version.value}-windows-x64-portable.exe` },
    ]
  }
  if (platform.value === 'macos') {
    const suffix = architecture.value === 'arm64' ? 'arm64' : 'x64'
    return [
      { key: 'dmg', label: '安装镜像', extension: 'dmg', filename: `Terma-${version.value}-macos-${suffix}.dmg` },
    ]
  }
  if (platform.value === 'fnos') {
    const suffix = architecture.value === 'arm64' ? 'arm64' : 'x64'
    const filename = `Terma-${version.value}-fnos-${suffix}.fpk`
    return [
      { key: 'fpk', label: '应用安装包', extension: 'fpk', filename },
      { key: 'fpk-checksum', label: '安装包校验', extension: 'sha256', filename: `${filename}.sha256` },
    ]
  }
  return [
    { key: 'appimage', label: 'AppImage', extension: 'AppImage', filename: `Terma-${version.value}-linux-x86_64.AppImage` },
    { key: 'deb', label: 'DEB', extension: 'deb', filename: `Terma-${version.value}-linux-amd64.deb` },
    { key: 'rpm', label: 'RPM', extension: 'rpm', filename: `Terma-${version.value}-linux-x86_64.rpm` },
  ]
})

const version = computed(() => String(release.value.tag_name || fallbackTag).replace(/^v/i, ''))
const releaseTag = computed(() => String(release.value.tag_name || fallbackTag).replace(/[^\w.-]/g, ''))
const releasePage = computed(() => `https://github.com/${repository}/releases/tag/${releaseTag.value}`)
const channelLabel = computed(() => channel.value === 'accelerated' ? 'GitHub 加速' : 'GitHub 直连')
const checksumName = computed(() => 'SHA256SUMS')

function assetByName(name: string) {
  return (release.value.assets || []).find(asset => asset?.name === name)
}

function hasAsset(name: string) {
  return Boolean(assetByName(name)) || !(release.value.assets || []).length
}

function directUrl(name: string) {
  return `https://github.com/${repository}/releases/download/${releaseTag.value}/${encodeURIComponent(name)}`
}

function assetUrl(name: string) {
  const direct = directUrl(name)
  return channel.value === 'accelerated' ? `https://ghfast.top/${direct}` : direct
}

function formatSize(size?: number) {
  const bytes = Number(size || 0)
  if (!bytes) return 'GitHub 发布时显示'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${Math.max(1, Math.round(bytes / 1024))} KiB`
}

function setPlatform(value: typeof platform.value) {
  platform.value = value
  if (value !== 'macos' && value !== 'fnos') architecture.value = 'x64'
}

function onPlatformChange(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (value === 'windows' || value === 'macos' || value === 'linux' || value === 'fnos' || value === 'android') setPlatform(value)
}

onMounted(async () => {
  const userAgent = navigator.userAgent.toLowerCase()
  if (userAgent.includes('android')) {
    platform.value = 'android'
  } else if (userAgent.includes('mac')) {
    platform.value = 'macos'
    architecture.value = userAgent.includes('arm') ? 'arm64' : 'x64'
  } else if (userAgent.includes('linux')) {
    platform.value = 'linux'
  }
  try {
    const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = await response.json() as ReleaseInfo
    if (!/^v?\d+\.\d+\.\d+/.test(String(data.tag_name || ''))) throw new Error('invalid release')
    release.value = data
  } catch {
    error.value = 'GitHub 最新版本暂时读取失败，已保留当前版本的下载链接；也可以打开 Release 页面查看所有版本。'
  } finally {
    loading.value = false
  }
})
</script>

<template>
<div class="terma-download-panel">
  <div class="terma-download-toolbar">
    <label>
      <span>下载通道</span>
      <select v-model="channel">
        <option value="accelerated">GitHub 加速</option>
        <option value="direct">GitHub 直连</option>
      </select>
    </label>
    <label>
      <span>操作系统</span>
      <select :value="platform" @change="onPlatformChange">
        <option v-for="item in platformOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
      </select>
    </label>
    <label v-if="platform === 'macos' || platform === 'fnos'">
      <span>架构</span>
      <select v-model="architecture">
        <option value="x64">{{ platform === 'macos' ? 'Intel x64' : 'x64' }}</option>
        <option value="arm64">{{ platform === 'macos' ? 'Apple Silicon arm64' : 'ARM64' }}</option>
      </select>
    </label>
  </div>

  <div class="terma-download-release">
    <div>
      <span class="terma-download-kicker">当前版本</span>
      <strong>{{ releaseTag }}</strong>
      <small v-if="release.published_at">发布于 {{ new Date(release.published_at).toLocaleDateString('zh-CN') }}</small>
    </div>
    <a :href="releasePage" target="_blank" rel="noopener">查看 GitHub Release</a>
  </div>

  <div v-if="loading" class="terma-download-state">正在读取 GitHub 最新 Release…</div>
  <div v-if="error" class="terma-download-note">{{ error }}</div>

  <div class="terma-download-table" role="table" :aria-label="platform + ' 下载列表'">
    <div class="terma-download-row terma-download-head" role="row">
      <span>类型</span><span>文件</span><span>大小</span><span>操作</span>
    </div>
    <div v-for="item in definitions" :key="item.key" class="terma-download-row" role="row">
      <strong>{{ item.label }}</strong>
      <code>{{ item.filename }}</code>
      <span>{{ formatSize(assetByName(item.filename)?.size) }}</span>
      <a v-if="hasAsset(item.filename)" :href="assetUrl(item.filename)" target="_blank" rel="noopener" class="terma-download-action">下载</a>
      <span v-else class="terma-download-unavailable" title="当前版本未提供">未提供</span>
    </div>
    <div class="terma-download-row" role="row">
      <strong>校验文件</strong>
      <code>{{ checksumName }}</code>
      <span>{{ formatSize(assetByName(checksumName)?.size) }}</span>
      <a v-if="hasAsset(checksumName)" :href="assetUrl(checksumName)" target="_blank" rel="noopener" class="terma-download-action">下载</a>
      <span v-else class="terma-download-unavailable" title="当前版本未提供">未提供</span>
    </div>
  </div>

  <div v-if="platform === 'android'" class="terma-download-state">Android 客户端当前仅提供 arm64-v8a 安装包，适用于 Android 8 或更高版本。</div>

  <div class="terma-download-footer">
    <span>当前通道：{{ channelLabel }}。加速线路不可用时可切换到直连。</span>
    <span>下载后建议使用 <code>SHA256SUMS</code> 校验文件完整性。</span>
  </div>
</div>
</template>
