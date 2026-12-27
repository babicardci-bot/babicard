// Services d'emails jetables / temporaires — inscriptions refusées.
// Les sous-domaines sont aussi bloqués (ex. abc.mailinator.com).
// Pour en ajouter sans redéployer : variable Railway BLOCKED_EMAIL_DOMAINS=dom1.com,dom2.com
const DOMAINS = [
  // Utilisés contre Babicard
  'fldubai.com', 'euploading.com', 'mailnesia.com',
  // Mailinator et alias
  'mailinator.com', 'mailinator.net', 'mailinator2.com', 'reallymymail.com', 'binkmail.com', 'bobmail.info',
  'chammy.info', 'devnullmail.com', 'letthemeatspam.com', 'mailinater.com', 'notmailinator.com',
  'sogetthis.com', 'spamhereplease.com', 'superrito.com', 'suremail.info', 'thisisnotmyrealemail.com',
  'tradermail.info', 'veryrealemail.com', 'zippymail.info', 'spambooger.com', 'safetymail.info',
  // Yopmail et alias
  'yopmail.com', 'yopmail.fr', 'yopmail.net', 'cool.fr.nf', 'jetable.fr.nf', 'nospam.ze.tc', 'nomail.xl.cx',
  'mega.zik.dj', 'speed.1s.fr', 'courriel.fr.nf', 'moncourrier.fr.nf', 'monemail.fr.nf', 'monmail.fr.nf',
  // Guerrilla Mail
  'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamail.biz', 'guerrillamail.de',
  'guerrillamail.info', 'guerrillamailblock.com', 'grr.la', 'sharklasers.com', 'pokemail.net', 'spam4.me',
  // 10minutemail, temp-mail et similaires
  '10minutemail.com', '10minutemail.net', '10minutemail.co.uk', '10minemail.com', '10mail.org',
  '20minutemail.com', '20minutemail.it', 'minutemail.com', 'temp-mail.org', 'temp-mail.io', 'tempmail.com',
  'tempmail.net', 'tempmail.dev', 'tempmail.plus', 'tempmailo.com', 'tempmailaddress.com', 'tempr.email',
  'tempinbox.com', 'temporary-mail.net', 'temporarymail.com', 'tmpmail.org', 'tmpmail.net', 'tmpeml.com',
  'tmails.net', 'tmail.ws', 'emailtemporanea.net', 'emailtemporar.ro', 'fakemail.net', 'fakeinbox.com',
  'fakemailgenerator.com', 'throwawaymail.com', 'trashmail.com', 'trashmail.net', 'trashmail.de',
  'trashmail.me', 'trashmail.io', 'trashmail.ws', 'trash-mail.com', 'trashmailer.com', 'wegwerfmail.de',
  'wegwerfmail.net', 'wegwerfemail.de', 'einrot.com', 'spamgourmet.com', 'spambox.us', 'spamfree24.org',
  'mytemp.email', 'mohmal.com', 'emailondeck.com', 'getnada.com', 'nada.email', 'inboxkitten.com',
  'dropmail.me', 'dispostable.com', 'discard.email', 'discardmail.com', 'disposablemail.com',
  'disposableinbox.com', 'mailcatch.com', 'maildrop.cc', 'mailsac.com', 'mailpoof.com', 'mailtemp.info',
  'mail-temp.com', 'mail.tm', 'mailto.plus', 'fexpost.com', 'fexbox.org', 'mailbox.in.ua', 'rover.info',
  'chitthi.in', 'fextemp.com', 'any.pink', 'merepost.com', 'mintemail.com', 'mvrht.com', 'spamex.com',
  'harakirimail.com', 'incognitomail.org', 'jetable.org', 'jetable.com', 'kasmail.com', 'koszmail.pl',
  'mailexpire.com', 'mailforspam.com', 'mailmetrash.com', 'mailnull.com', 'meltmail.com', 'mt2015.com',
  'mytrashmail.com', 'no-spam.ws', 'nowmymail.com', 'objectmail.com', 'onewaymail.com', 'owlpic.com',
  'proxymail.eu', 'putthisinyourspamdatabase.com', 'rcpt.at', 'rmqkr.net', 'shortmail.net', 'sneakemail.com',
  'sofimail.com', 'spamavert.com', 'spamcorptastic.com', 'spamday.com', 'spamspot.com', 'spamthis.co.uk',
  'tempemail.net', 'tempomail.fr', 'thankyou2010.com', 'trbvm.com', 'uggsrock.com', 'wh4f.org', 'xagloo.com',
  'yep.it', 'zoemail.org', 'emailfake.com', 'emailnax.com', 'email-fake.com', 'generator.email',
  'cuvox.de', 'dayrep.com', 'armyspy.com', 'fleckens.hu', 'gustr.com', 'jourrapide.com', 'rhyta.com',
  'superrito.com', 'teleworm.us', 'burnermail.io', 'mailnator.com', 'luxusmail.org', 'tempail.com',
  'emltmp.com', 'vomoto.com', 'byom.de', 'cs.email', 'ezztt.com', 'linshiyouxiang.net', 'bccto.me',
  'chacuo.net', '027168.com', 'moakt.com', 'moakt.cc', 'tmpbox.net', 'disbox.net', 'disbox.org',
  'tempmail.us.com', 'gmailnator.com', 'emailnator.com', 'smailpro.com', 'crazymailing.com', 'mailgen.biz',
  'ruu.kr', 'vusra.com', 'qiott.com', 'wuuvo.com', 'zeroe.ml', 'mail7.io', 'mailhazard.com', 'spamdecoy.net',
  '33mail.com', 'anonaddy.me', 'mailslurp.com', 'inboxbear.com', 'emailsensei.com', 'tempmail.ninja',
  'secmail.pro', '1secmail.com', '1secmail.net', '1secmail.org', 'kzccv.com', 'qiott.com', 'wwjmp.com',
  'esiix.com', 'xojxe.com', 'yoggm.com', 'oosln.com', 'vddaz.com', 'icznn.com', 'laafd.com', 'txcct.com',
];

const BLOCKED = new Set([
  ...DOMAINS,
  ...(process.env.BLOCKED_EMAIL_DOMAINS || '').split(',').map(d => d.trim().toLowerCase()).filter(Boolean)
]);

// true si l'email appartient à un service jetable (sous-domaines inclus : abc.mailinator.com)
function isDisposableEmail(email) {
  const domain = String(email || '').toLowerCase().trim().split('@').pop().replace(/\.+$/, '');
  if (!domain) return false;
  if (BLOCKED.has(domain)) return true;
  const parts = domain.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    if (BLOCKED.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}

module.exports = { DOMAINS, isDisposableEmail };
