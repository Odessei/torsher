import { messages } from '@torsher/i18n'

export const tvMessages = {
  en_US: {
    ...messages.en_US,
    playerDisplay: {
      fullscreen: 'Full screen',
      exitFullscreen: 'Exit full screen',
      fullscreenUnavailable: 'Could not switch full screen mode',
      rotatePortrait: 'Portrait mode',
      rotateLandscape: 'Landscape mode',
    },
  },
  ru_RU: {
    ...messages.ru_RU,
    playerDisplay: {
      fullscreen: 'На весь экран',
      exitFullscreen: 'Выйти из полноэкранного режима',
      fullscreenUnavailable: 'Не удалось переключить полноэкранный режим',
      rotatePortrait: 'Вертикальный режим',
      rotateLandscape: 'Горизонтальный режим',
    },
  },
  zh_CN: {
    ...messages.zh_CN,
    playerDisplay: {
      fullscreen: '全屏',
      exitFullscreen: '退出全屏',
      fullscreenUnavailable: '无法切换全屏模式',
      rotatePortrait: '竖屏模式',
      rotateLandscape: '横屏模式',
    },
  },
}
