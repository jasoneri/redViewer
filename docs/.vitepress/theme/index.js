import DefaultTheme from 'vitepress/theme'
import MyLayout from './MyLayout.vue'
import './custom.css'
import HomeDemoVideo from './components/HomeDemoVideo.vue'
import AffCards from './components/AffCards.vue'

export default {
  extends: DefaultTheme,
  Layout: MyLayout,
  enhanceApp({ app }) {
    app.component('HomeDemoVideo', HomeDemoVideo)
    app.component('AffCards', AffCards)
  }
}