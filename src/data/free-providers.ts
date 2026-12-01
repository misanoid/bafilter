// Paid-only mailbox providers (e.g. Fastmail and Posteo) are deliberately absent.
export const freeProviders = `
gmail.com googlemail.com outlook.com hotmail.com live.com msn.com
hotmail.co.uk hotmail.fr hotmail.it hotmail.de hotmail.es hotmail.ca
hotmail.com.au hotmail.com.br hotmail.com.tr hotmail.co.jp hotmail.nl hotmail.be
live.co.uk live.fr live.it live.nl live.de live.ca live.dk live.se live.be live.com.au
outlook.fr outlook.de outlook.it outlook.es outlook.be outlook.jp outlook.com.br
yahoo.com yahoo.co.uk yahoo.fr yahoo.de yahoo.it yahoo.es yahoo.ca yahoo.ie
yahoo.com.au yahoo.co.jp yahoo.co.in yahoo.co.nz yahoo.com.br yahoo.com.mx
yahoo.com.sg yahoo.com.hk yahoo.co.id yahoo.co.kr yahoo.com.tw yahoo.com.ar ymail.com rocketmail.com
icloud.com me.com mac.com aol.com aim.com aol.co.uk aol.de aol.fr
proton.me protonmail.com protonmail.ch pm.me tutanota.com tuta.io tuta.com tutamail.com keemail.me
gmx.com gmx.net gmx.de gmx.at gmx.ch gmx.fr web.de mail.com email.com usa.com
consultant.com engineer.com accountant.com musician.org europe.com asia.com myself.com
yandex.ru yandex.com ya.ru yandex.kz yandex.by mail.ru inbox.ru list.ru bk.ru internet.ru
rambler.ru lenta.ru autorambler.ru ro.ru
qq.com foxmail.com 163.com 126.com yeah.net sina.com sina.cn sohu.com 21cn.com
naver.com daum.net hanmail.net nate.com kakao.com
laposte.net libero.it virgilio.it tiscali.it seznam.cz email.cz centrum.cz post.cz atlas.cz
wp.pl onet.pl interia.pl o2.pl poczta.onet.pl gazeta.pl ukr.net i.ua meta.ua
inbox.lv inbox.lt abv.bg mail.bg freemail.hu citromail.hu rediffmail.com
mailfence.com mailo.com netcourrier.com zoho.com zohomail.com
`
  .trim()
  .split(/\s+/);
