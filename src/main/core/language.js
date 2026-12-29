'use strict';

/**
 * Program İngilizce başlar; Türkçe ayarlardan seçilir.
 *
 * Kullanıcının gördüğü metin iki dilde yan yana yazılır: say('Done', 'Tamam').
 * Teknik günlük yalnızca İngilizcedir.
 */
const current = () => (require('./store').get().ui.language === 'tr' ? 'tr' : 'en');

const say = (en, tr) => (current() === 'tr' ? tr : en);

module.exports = { current, say };
