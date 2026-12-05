/// <reference types="vite/client" />

declare module '*.yml?raw' {
  const content: string
  export default content
}

declare module '*.yaml?raw' {
  const content: string
  export default content
}

// Battery Status API is not yet in the bundled lib.dom typings for this tsconfig.
// Declare only what the micro-header clock/battery group uses (RVUX005). No `as any`.
interface BatteryManagerEventTarget {
  onlevelchange: ((this: BatteryManager, ev: Event) => unknown) | null
  onchargingchange: ((this: BatteryManager, ev: Event) => unknown) | null
  addEventListener(
    type: 'levelchange' | 'chargingchange' | 'chargingtimechange' | 'dischargingtimechange',
    listener: (this: BatteryManager, ev: Event) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void
  removeEventListener(
    type: 'levelchange' | 'chargingchange' | 'chargingtimechange' | 'dischargingtimechange',
    listener: (this: BatteryManager, ev: Event) => unknown,
    options?: boolean | EventListenerOptions,
  ): void
}

interface BatteryManager extends BatteryManagerEventTarget {
  readonly charging: boolean
  readonly chargingTime: number
  readonly dischargingTime: number
  readonly level: number
}

interface Navigator {
  getBattery?: () => Promise<BatteryManager>
}
