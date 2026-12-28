import { WebGL1Renderer } from 'jassub/dist/worker/renderers/webgl1-renderer.js'
import { WebGL2Renderer } from 'jassub/dist/worker/renderers/webgl2-renderer.js'
import 'jassub/dist/worker/worker.js'

// JASSUB 2.5.39 selects the renderer on the first message. Skip both GL
// probes only in this dedicated worker so its built-in Canvas2D fallback
// receives the original canvas. Other workers and video are unaffected.
WebGL2Renderer.isSupported = () => undefined
WebGL1Renderer.isSupported = () => undefined
