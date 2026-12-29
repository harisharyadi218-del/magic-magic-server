'use strict';
class UserError extends Error {
  constructor(msg, code) { super(msg); this.code = code || 'bad'; }
}
const VARIANTS = ['classic', 'normal', 'joker', 'dice', 'domino', 'bingo'];
const TIME = { '3+2': [180, 2], '5+0': [300, 0], '10+0': [600, 0], '10+5': [600, 5], '15+10': [900, 10] };
const defaultTc = variant => (variant === 'normal' ? '10+0' : '10+5');
module.exports = { UserError, VARIANTS, TIME, defaultTc };
