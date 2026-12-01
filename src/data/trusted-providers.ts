// Exact mailbox domains. A delegated subdomain does not inherit provider trust.
export const trustedProviders = `
gmail.com googlemail.com outlook.com hotmail.com live.com msn.com
hotmail.co.uk hotmail.fr hotmail.it hotmail.de hotmail.es hotmail.ca
live.co.uk live.fr live.it live.nl live.de live.ca outlook.fr outlook.de
yahoo.com yahoo.co.uk yahoo.fr yahoo.de yahoo.it yahoo.es yahoo.ca
yahoo.com.au yahoo.co.jp yahoo.co.in yahoo.co.nz yahoo.com.br yahoo.com.mx
yahoo.com.sg yahoo.com.hk ymail.com rocketmail.com
icloud.com me.com mac.com aol.com aim.com
proton.me protonmail.com protonmail.ch pm.me
fastmail.com fastmail.fm fastmail.net hey.com tutanota.com tuta.io tuta.com tutamail.com
gmx.com gmx.net gmx.de gmx.at gmx.ch web.de mail.com posteo.de mailbox.org
yandex.ru yandex.com ya.ru yandex.kz yandex.by mail.ru inbox.ru list.ru bk.ru internet.ru
qq.com foxmail.com 163.com 126.com yeah.net sina.com sohu.com
naver.com daum.net hanmail.net nate.com kakao.com
orange.fr wanadoo.fr laposte.net free.fr sfr.fr bbox.fr
libero.it virgilio.it alice.it tiscali.it seznam.cz email.cz centrum.cz
wp.pl onet.pl interia.pl o2.pl ukr.net i.ua
`
  .trim()
  .split(/\s+/);
