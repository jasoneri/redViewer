<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import { AFF_ITEMS, loadRemoteAffItems, resolveItemState } from '../../shared/aff.js'

const showQuota = ref(false)
const items = shallowRef(AFF_ITEMS)
const remoteError = ref<Error | null>(null)
const cards = computed(() => items.value.map((item) => ({ item, state: resolveItemState(item) })))

onMounted(async () => {
  showQuota.value = new URLSearchParams(window.location.search).get('affDebug') === '1'
  const result = await loadRemoteAffItems(import.meta.env.VITE_AFF_CONFIG_URL, AFF_ITEMS)
  items.value = result.items
  remoteError.value = result.error ?? null
  for (const { state } of cards.value) {
    if (state.configError) console.error('[aff] 配置错误', state.configError)
  }
})
</script>

<template>
  <div class="aff-grid" :data-aff-error="remoteError ? 'true' : undefined">
    <p v-if="remoteError" class="aff-remote-error" role="alert">
      推广配置远端加载失败（{{ remoteError.message }}），当前为本地兜底链接
    </p>
    <a
      v-for="{ item, state } in cards"
      :key="item.id"
      class="aff-card"
      :href="state.account?.url"
      target="_blank"
      rel="noreferrer sponsored"
      :data-exhausted="showQuota && state.exhausted ? 'true' : undefined"
      :data-near-limit="showQuota && state.nearLimit ? 'true' : undefined"
    >
      <img :src="item.logo" :alt="item.name" />
      <span class="aff-card__text">
        <span class="aff-card__title">{{ item.name }}</span>
        <span class="aff-card__desc">{{ item.desc }}</span>
      </span>
      <span v-if="showQuota" class="aff-card__badge">
        <template v-if="state.configError">配置错误 · </template>已用 {{ state.account?.used ?? '-' }}<template v-if="item.quota.limit !== null">/{{ item.quota.limit }}</template>
      </span>
    </a>
  </div>
</template>
