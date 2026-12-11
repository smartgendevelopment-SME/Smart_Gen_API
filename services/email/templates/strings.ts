/**
 * BE-11 email text in English, Sinhala and Tamil.
 *
 * {placeholders} are filled from the email's variables (HTML-escaped). Keep the same placeholders
 * in every language. Sinhala and Tamil text needs a review by a native speaker before go-live.
 * Never put a token, code or link in a subject.
 */

export const LANGUAGES = ["en", "si", "ta"] as const;
export type Language = (typeof LANGUAGES)[number];

export const TEMPLATES = [
  "RESET_PASSWORD",
  "PASSWORD_CHANGED",
  "VERIFY_EMAIL",
  "REQUEST_RECEIVED",
  "REQUEST_APPROVED",
  "REQUEST_REJECTED",
  "ADMIN_NEW_REQUEST",
  "INVITATION",
] as const;
export type TemplateKey = (typeof TEMPLATES)[number];

/** One email's text. Optional parts are shown only when their variables are present. */
export type TemplateText = {
  subject: string;
  preview: string;
  heading: string;
  /** Paragraphs before the code / button. */
  intro: string[];
  /** Shown above the code box when `code` is set (VERIFY_EMAIL). */
  codeHint?: string;
  /** Used instead of `intro` when the email has no code (VERIFY_EMAIL sent as a link). */
  introLinkOnly?: string[];
  /** A labelled quote under the intro (rejection reason, applicant note). */
  quoteLabel?: string;
  button?: string;
  /** Paragraphs after the button. */
  outro?: string[];
};

type Common = {
  greeting: string;
  greetingNoName: string;
  linkFallback: string;
  footer: string;
  supportWithContact: string;
  supportDefault: string;
  roles: Record<string, string>;
  locale: string;
};

export const COMMON: Record<Language, Common> = {
  en: {
    greeting: "Hi {name},",
    greetingNoName: "Hello,",
    linkFallback: "If the button doesn't work, copy this link into your browser:",
    footer: "This email was sent by SmartGen.",
    supportWithContact: "Need help? Contact {support_contact}.",
    supportDefault: "Need help? Contact your administrator.",
    roles: { admin: "Admin", manager: "Manager", technician: "Technician", front_desk: "Front desk", customer: "Customer" },
    locale: "en-GB",
  },
  si: {
    greeting: "ආයුබෝවන් {name},",
    greetingNoName: "ආයුබෝවන්,",
    linkFallback: "බොත්තම ක්‍රියා නොකරන්නේ නම්, මෙම සබැඳිය ඔබගේ බ්‍රවුසරයට පිටපත් කරන්න:",
    footer: "මෙම විද්‍යුත් තැපෑල SmartGen මගින් එවන ලදී.",
    supportWithContact: "උදව් අවශ්‍යද? {support_contact} අමතන්න.",
    supportDefault: "උදව් අවශ්‍යද? ඔබගේ පරිපාලක අමතන්න.",
    roles: { admin: "පරිපාලක", manager: "කළමනාකරු", technician: "කාර්මික ශිල්පී", front_desk: "පිළිගැනීමේ නිලධාරී", customer: "පාරිභෝගික" },
    locale: "si-LK",
  },
  ta: {
    greeting: "வணக்கம் {name},",
    greetingNoName: "வணக்கம்,",
    linkFallback: "பொத்தான் வேலை செய்யவில்லை என்றால், இந்த இணைப்பை உங்கள் உலாவியில் நகலெடுத்து ஒட்டவும்:",
    footer: "இந்த மின்னஞ்சல் SmartGen ஆல் அனுப்பப்பட்டது.",
    supportWithContact: "உதவி தேவையா? {support_contact} ஐத் தொடர்புகொள்ளவும்.",
    supportDefault: "உதவி தேவையா? உங்கள் நிர்வாகியைத் தொடர்புகொள்ளவும்.",
    roles: { admin: "நிர்வாகி", manager: "மேலாளர்", technician: "தொழில்நுட்ப வல்லுநர்", front_desk: "வரவேற்பாளர்", customer: "வாடிக்கையாளர்" },
    locale: "ta-LK",
  },
};

export const STRINGS: Record<TemplateKey, Record<Language, TemplateText>> = {
  RESET_PASSWORD: {
    en: {
      subject: "Reset your SmartGen password",
      preview: "Choose a new password for your SmartGen account.",
      heading: "Reset your password",
      intro: [
        "We received a request to reset the password for your SmartGen account. Click the button below to choose a new password.",
        "This link expires in {expires_in} minutes and can be used once.",
      ],
      button: "Reset password",
      outro: ["If you didn't ask for this, you can ignore this email. Your password won't change."],
    },
    si: {
      subject: "ඔබගේ SmartGen මුරපදය යළි සකසන්න",
      preview: "ඔබගේ SmartGen ගිණුම සඳහා නව මුරපදයක් තෝරන්න.",
      heading: "මුරපදය යළි සකසන්න",
      intro: [
        "ඔබගේ SmartGen ගිණුමේ මුරපදය යළි සැකසීමට ඉල්ලීමක් අපට ලැබුණි. නව මුරපදයක් තෝරා ගැනීමට පහත බොත්තම ක්ලික් කරන්න.",
        "මෙම සබැඳිය මිනිත්තු {expires_in} කින් කල් ඉකුත් වන අතර එක් වරක් පමණක් භාවිත කළ හැක.",
      ],
      button: "මුරපදය යළි සකසන්න",
      outro: ["ඔබ මෙය ඉල්ලුවේ නැතිනම්, මෙම විද්‍යුත් තැපෑල නොසලකා හරින්න. ඔබගේ මුරපදය වෙනස් නොවේ."],
    },
    ta: {
      subject: "உங்கள் SmartGen கடவுச்சொல்லை மீட்டமைக்கவும்",
      preview: "உங்கள் SmartGen கணக்கிற்குப் புதிய கடவுச்சொல்லைத் தேர்வுசெய்யவும்.",
      heading: "கடவுச்சொல்லை மீட்டமைக்கவும்",
      intro: [
        "உங்கள் SmartGen கணக்கின் கடவுச்சொல்லை மீட்டமைக்க ஒரு கோரிக்கை எங்களுக்குக் கிடைத்தது. புதிய கடவுச்சொல்லைத் தேர்வுசெய்ய கீழே உள்ள பொத்தானைக் கிளிக் செய்யவும்.",
        "இந்த இணைப்பு {expires_in} நிமிடங்களில் காலாவதியாகும், ஒருமுறை மட்டுமே பயன்படுத்த முடியும்.",
      ],
      button: "கடவுச்சொல்லை மீட்டமை",
      outro: ["நீங்கள் இதைக் கோரவில்லை என்றால், இந்த மின்னஞ்சலைப் புறக்கணிக்கவும். உங்கள் கடவுச்சொல் மாறாது."],
    },
  },

  PASSWORD_CHANGED: {
    en: {
      subject: "Your SmartGen password was changed",
      preview: "You have been signed out on all devices.",
      heading: "Your password was changed",
      intro: [
        "The password for your SmartGen account was just changed, and you have been signed out on all devices.",
        "If you didn't do this, reset your password straight away and contact support.",
      ],
      button: "Reset password",
    },
    si: {
      subject: "ඔබගේ SmartGen මුරපදය වෙනස් කරන ලදී",
      preview: "ඔබ සියලුම උපාංගවලින් ඉවත් කරන ලදී.",
      heading: "ඔබගේ මුරපදය වෙනස් කරන ලදී",
      intro: [
        "ඔබගේ SmartGen ගිණුමේ මුරපදය දැන් වෙනස් කරන ලද අතර, සියලුම උපාංගවලින් ඔබ ඉවත් කරන ලදී.",
        "මෙය ඔබ කළේ නැතිනම්, වහාම ඔබගේ මුරපදය යළි සකසා සහාය අමතන්න.",
      ],
      button: "මුරපදය යළි සකසන්න",
    },
    ta: {
      subject: "உங்கள் SmartGen கடவுச்சொல் மாற்றப்பட்டது",
      preview: "எல்லா சாதனங்களிலிருந்தும் நீங்கள் வெளியேற்றப்பட்டீர்கள்.",
      heading: "உங்கள் கடவுச்சொல் மாற்றப்பட்டது",
      intro: [
        "உங்கள் SmartGen கணக்கின் கடவுச்சொல் இப்போது மாற்றப்பட்டது, மேலும் எல்லா சாதனங்களிலிருந்தும் நீங்கள் வெளியேற்றப்பட்டீர்கள்.",
        "இதை நீங்கள் செய்யவில்லை என்றால், உடனடியாக உங்கள் கடவுச்சொல்லை மீட்டமைத்து ஆதரவைத் தொடர்புகொள்ளவும்.",
      ],
      button: "கடவுச்சொல்லை மீட்டமை",
    },
  },

  VERIFY_EMAIL: {
    en: {
      subject: "Verify your email address",
      preview: "Confirm your email address to finish creating your SmartGen account.",
      heading: "Verify your email address",
      intro: ["Use this code to confirm your email address. It expires in {expires_in} minutes."],
      codeHint: "Enter it on the verification screen:",
      introLinkOnly: ["Click the button below to confirm your email address and activate your SmartGen account."],
      button: "Verify email",
      outro: ["If you didn't create a SmartGen account, you can ignore this email."],
    },
    si: {
      subject: "ඔබගේ විද්‍යුත් තැපැල් ලිපිනය තහවුරු කරන්න",
      preview: "ඔබගේ SmartGen ගිණුම සෑදීම අවසන් කිරීමට විද්‍යුත් තැපැල් ලිපිනය තහවුරු කරන්න.",
      heading: "ඔබගේ විද්‍යුත් තැපැල් ලිපිනය තහවුරු කරන්න",
      intro: ["ඔබගේ විද්‍යුත් තැපැල් ලිපිනය තහවුරු කිරීමට මෙම කේතය භාවිත කරන්න. එය මිනිත්තු {expires_in} කින් කල් ඉකුත් වේ."],
      codeHint: "තහවුරු කිරීමේ තිරයේ එය ඇතුළත් කරන්න:",
      introLinkOnly: ["ඔබගේ SmartGen ගිණුම සක්‍රිය කිරීමට, පහත බොත්තම ක්ලික් කර ඔබගේ විද්‍යුත් තැපැල් ලිපිනය තහවුරු කරන්න."],
      button: "විද්‍යුත් තැපෑල තහවුරු කරන්න",
      outro: ["ඔබ SmartGen ගිණුමක් සෑදුවේ නැතිනම්, මෙම විද්‍යුත් තැපෑල නොසලකා හරින්න."],
    },
    ta: {
      subject: "உங்கள் மின்னஞ்சல் முகவரியை உறுதிப்படுத்தவும்",
      preview: "உங்கள் SmartGen கணக்கை உருவாக்கி முடிக்க மின்னஞ்சல் முகவரியை உறுதிப்படுத்தவும்.",
      heading: "உங்கள் மின்னஞ்சல் முகவரியை உறுதிப்படுத்தவும்",
      intro: ["உங்கள் மின்னஞ்சல் முகவரியை உறுதிப்படுத்த இந்தக் குறியீட்டைப் பயன்படுத்தவும். இது {expires_in} நிமிடங்களில் காலாவதியாகும்."],
      codeHint: "உறுதிப்படுத்தல் திரையில் இதை உள்ளிடவும்:",
      introLinkOnly: ["உங்கள் SmartGen கணக்கைச் செயல்படுத்த, கீழே உள்ள பொத்தானைக் கிளிக் செய்து உங்கள் மின்னஞ்சல் முகவரியை உறுதிப்படுத்தவும்."],
      button: "மின்னஞ்சலை உறுதிப்படுத்து",
      outro: ["நீங்கள் SmartGen கணக்கை உருவாக்கவில்லை என்றால், இந்த மின்னஞ்சலைப் புறக்கணிக்கவும்."],
    },
  },

  REQUEST_RECEIVED: {
    en: {
      subject: "We received your request to join {branch}",
      preview: "An administrator will review your request.",
      heading: "Request received",
      intro: [
        "We've received your request to join {branch} as {role}.",
        "A branch administrator will review it, and we'll email you as soon as there's a decision.",
      ],
      button: "Check status",
    },
    si: {
      subject: "{branch} වෙත සම්බන්ධ වීමට ඔබගේ ඉල්ලීම අපට ලැබුණි",
      preview: "පරිපාලකයෙක් ඔබගේ ඉල්ලීම සමාලෝචනය කරනු ඇත.",
      heading: "ඉල්ලීම ලැබුණි",
      intro: [
        "{role} ලෙස {branch} වෙත සම්බන්ධ වීමට ඔබගේ ඉල්ලීම අපට ලැබුණි.",
        "ශාඛා පරිපාලකයෙක් එය සමාලෝචනය කරනු ඇති අතර, තීරණයක් ලැබුණු වහාම අපි ඔබට විද්‍යුත් තැපෑලෙන් දන්වන්නෙමු.",
      ],
      button: "තත්ත්වය බලන්න",
    },
    ta: {
      subject: "{branch} இல் சேர உங்கள் கோரிக்கை கிடைத்தது",
      preview: "ஒரு நிர்வாகி உங்கள் கோரிக்கையை மதிப்பாய்வு செய்வார்.",
      heading: "கோரிக்கை பெறப்பட்டது",
      intro: [
        "{role} ஆக {branch} இல் சேர உங்கள் கோரிக்கை எங்களுக்குக் கிடைத்தது.",
        "கிளை நிர்வாகி அதை மதிப்பாய்வு செய்வார்; முடிவு எடுக்கப்பட்டவுடன் உங்களுக்கு மின்னஞ்சல் அனுப்புவோம்.",
      ],
      button: "நிலையைப் பார்க்கவும்",
    },
  },

  REQUEST_APPROVED: {
    en: {
      subject: "You're approved to join {branch}",
      preview: "You can now sign in to SmartGen.",
      heading: "You're approved",
      intro: ["Good news! Your request to join {branch} as {role} was approved. You can now sign in to SmartGen."],
      button: "Sign in",
    },
    si: {
      subject: "{branch} වෙත සම්බන්ධ වීමට ඔබ අනුමත කර ඇත",
      preview: "ඔබට දැන් SmartGen වෙත පිවිසිය හැක.",
      heading: "ඔබ අනුමත කර ඇත",
      intro: ["සුබ පුවතක්! {role} ලෙස {branch} වෙත සම්බන්ධ වීමට ඔබගේ ඉල්ලීම අනුමත කරන ලදී. ඔබට දැන් SmartGen වෙත පිවිසිය හැක."],
      button: "පිවිසෙන්න",
    },
    ta: {
      subject: "{branch} இல் சேர நீங்கள் அங்கீகரிக்கப்பட்டீர்கள்",
      preview: "இப்போது நீங்கள் SmartGen இல் உள்நுழையலாம்.",
      heading: "நீங்கள் அங்கீகரிக்கப்பட்டீர்கள்",
      intro: ["நல்ல செய்தி! {role} ஆக {branch} இல் சேர உங்கள் கோரிக்கை அங்கீகரிக்கப்பட்டது. இப்போது நீங்கள் SmartGen இல் உள்நுழையலாம்."],
      button: "உள்நுழைக",
    },
  },

  REQUEST_REJECTED: {
    en: {
      subject: "Update on your request to join {branch}",
      preview: "Your request was not approved.",
      heading: "Your request was not approved",
      intro: ["Your request to join {branch} was not approved."],
      quoteLabel: "Reason:",
      outro: ["You can sign in to update your details and send a new request."],
      button: "Sign in",
    },
    si: {
      subject: "{branch} වෙත සම්බන්ධ වීමේ ඔබගේ ඉල්ලීම පිළිබඳ යාවත්කාලීන කිරීමක්",
      preview: "ඔබගේ ඉල්ලීම අනුමත නොකෙරිණි.",
      heading: "ඔබගේ ඉල්ලීම අනුමත නොකෙරිණි",
      intro: ["{branch} වෙත සම්බන්ධ වීමට ඔබගේ ඉල්ලීම අනුමත නොකෙරිණි."],
      quoteLabel: "හේතුව:",
      outro: ["ඔබගේ විස්තර යාවත්කාලීන කර නව ඉල්ලීමක් යැවීමට පිවිසෙන්න."],
      button: "පිවිසෙන්න",
    },
    ta: {
      subject: "{branch} இல் சேரும் உங்கள் கோரிக்கை பற்றிய தகவல்",
      preview: "உங்கள் கோரிக்கை அங்கீகரிக்கப்படவில்லை.",
      heading: "உங்கள் கோரிக்கை அங்கீகரிக்கப்படவில்லை",
      intro: ["{branch} இல் சேரும் உங்கள் கோரிக்கை அங்கீகரிக்கப்படவில்லை."],
      quoteLabel: "காரணம்:",
      outro: ["உங்கள் விவரங்களைப் புதுப்பித்து புதிய கோரிக்கையை அனுப்ப உள்நுழையவும்."],
      button: "உள்நுழைக",
    },
  },

  ADMIN_NEW_REQUEST: {
    en: {
      subject: "New registration request for {branch}",
      preview: "A new staff member is waiting for your review.",
      heading: "New registration request",
      intro: ["{requester} ({requester_email}) asked to join {branch} as {role}."],
      quoteLabel: "Note from the applicant:",
      button: "Review request",
    },
    si: {
      subject: "{branch} සඳහා නව ලියාපදිංචි ඉල්ලීමක්",
      preview: "නව කාර්ය මණ්ඩල සාමාජිකයෙක් ඔබගේ සමාලෝචනය සඳහා රැඳී සිටී.",
      heading: "නව ලියාපදිංචි ඉල්ලීමක්",
      intro: ["{requester} ({requester_email}) {role} ලෙස {branch} වෙත සම්බන්ධ වීමට ඉල්ලා ඇත."],
      quoteLabel: "අයදුම්කරුගේ සටහන:",
      button: "ඉල්ලීම සමාලෝචනය කරන්න",
    },
    ta: {
      subject: "{branch} க்கான புதிய பதிவுக் கோரிக்கை",
      preview: "புதிய ஊழியர் ஒருவர் உங்கள் மதிப்பாய்வுக்காகக் காத்திருக்கிறார்.",
      heading: "புதிய பதிவுக் கோரிக்கை",
      intro: ["{requester} ({requester_email}) {role} ஆக {branch} இல் சேரக் கோரியுள்ளார்."],
      quoteLabel: "விண்ணப்பதாரரின் குறிப்பு:",
      button: "கோரிக்கையை மதிப்பாய்வு செய்",
    },
  },

  INVITATION: {
    en: {
      subject: "{inviter} invited you to join {company} on SmartGen",
      preview: "Accept the invitation to create your account.",
      heading: "You're invited",
      intro: ["{inviter} invited you to join {company} ({branch}) as {role}.", "The link works once and expires on {expires_at}."],
      button: "Accept invitation",
      outro: ["If you weren't expecting this, you can ignore this email."],
    },
    si: {
      subject: "SmartGen හි {company} වෙත සම්බන්ධ වීමට {inviter} ඔබට ආරාධනා කර ඇත",
      preview: "ඔබගේ ගිණුම සෑදීමට ආරාධනාව පිළිගන්න.",
      heading: "ඔබට ආරාධනා කර ඇත",
      intro: ["{role} ලෙස {company} ({branch}) වෙත සම්බන්ධ වීමට {inviter} ඔබට ආරාධනා කර ඇත.", "මෙම සබැඳිය එක් වරක් පමණක් ක්‍රියා කරන අතර {expires_at} දින කල් ඉකුත් වේ."],
      button: "ආරාධනාව පිළිගන්න",
      outro: ["ඔබ මෙය බලාපොරොත්තු නොවූයේ නම්, මෙම විද්‍යුත් තැපෑල නොසලකා හරින්න."],
    },
    ta: {
      subject: "SmartGen இல் {company} இல் சேர {inviter} உங்களை அழைத்துள்ளார்",
      preview: "உங்கள் கணக்கை உருவாக்க அழைப்பை ஏற்கவும்.",
      heading: "உங்களுக்கு அழைப்பு",
      intro: ["{role} ஆக {company} ({branch}) இல் சேர {inviter} உங்களை அழைத்துள்ளார்.", "இந்த இணைப்பு ஒருமுறை மட்டுமே வேலை செய்யும், {expires_at} அன்று காலாவதியாகும்."],
      button: "அழைப்பை ஏற்கவும்",
      outro: ["நீங்கள் இதை எதிர்பார்க்கவில்லை என்றால், இந்த மின்னஞ்சலைப் புறக்கணிக்கவும்."],
    },
  },
};
