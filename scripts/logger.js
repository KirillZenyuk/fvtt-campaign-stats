import { MODULE_ID, MODULE_TITLE, SETTINGS } from './constants.js'

const TITLE_STYLE = [
  'background: #7c3f00',
  'color: #fff7ed',
  'font-weight: 700',
  'padding: 2px 6px',
  'border-radius: 3px',
].join(';')

const MESSAGE_STYLE = [
  'color: #7c3f00',
  'font-weight: 600',
].join(';')

function write(level, message, ...args) {
  console[level](`%c${MODULE_TITLE}%c ${message}`, TITLE_STYLE, MESSAGE_STYLE, ...args)
}

function isDebugEnabled() {
  try {
    return game.settings.get(MODULE_ID, SETTINGS.DEBUG)
  } catch (_error) {
    return false
  }
}

export const logger = {
  info: (message, ...args) => write('info', message, ...args),
  warn: (message, ...args) => write('warn', message, ...args),
  error: (message, ...args) => write('error', message, ...args),
  debug: (message, ...args) => {
    if (isDebugEnabled()) write('debug', message, ...args)
  },
}
