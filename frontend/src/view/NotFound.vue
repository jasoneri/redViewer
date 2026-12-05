<template>
  <div class="not-found">
    <el-result icon="warning" title="404" sub-title="页面不存在，可能链接已失效">
      <template #extra>
        <el-button type="primary" @click="goHome">回到书库</el-button>
      </template>
    </el-result>
  </div>
</template>

<script setup>
import { useRouter } from 'vue-router'

const router = useRouter()
const goHome = () => router.push('/')
</script>

<style scoped lang="scss">
.not-found {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
}
</style>
