# Kayıt ve izleme: denetim kaydı, etkinlik kaydı ve konsol kayıtları

Panel, insanların yaptıklarını üç katmanda tutar. Üçü de **Yönetim → Denetim** sayfasının sekmelerinde
görülür ve `audit.view` yetkisi ister. Ayarlar **Yönetim → Ayarlar → Erişim → Kayıt ve izleme**
altındadır (`settings.manage`).

| Katman | Ne tutar | Nerede |
|---|---|---|
| **Denetim kaydı** | Seçilmiş, anlamı olan olaylar: giriş, çıkış, başarısız giriş, sunucu oluşturma, silme, yetki ve ayar değişiklikleri, ödeme, konsol açılıp kapanması (yaklaşık 270 olay türü) | `audit_events` |
| **Etkinlik kaydı** | Her istek: kim (hesap, API anahtarı ya da giriş yapmamış biri), ne (yöntem, yol ve API başvurusundaki açıklaması), sonuç (durum kodu, hata kodu, süre), nereden (IP, tarayıcı ve işletim sistemi), hangi veriyle (gizli alanlar maskeli) | `request_log` |
| **Konsol kayıtları** | Konsol (VNC) oturumlarının ekranı ve istenirse klavye ile fare girişi, sıkıştırılmış | `console_recordings` birimi ve tablosu |

## Etkinlik kaydı

Ayar **Etkinlik kaydı** üç düzeydedir:

- **Kapalı:** istek kaydı tutulmaz; denetim kaydı yine çalışır.
- **Değişiklikler** (varsayılan): bir şeyi değiştiren her istek (`POST`, `PUT`, `PATCH`, `DELETE`). Giriş
  yapmamış birinin giriş, kayıt ve parola sıfırlama denemeleri de buna girer.
- **Her şey:** ayrıca panelde açılan her sayfa (`VIEW` satırı, sayfanın adıyla) ve API anahtarıyla ya da indirerek
  yapılan her okuma (`GET`). Panelin kendi arka plan okumaları (listelerin yüklenmesi ve yenilenmesi, menü sayaçları,
  oturum yoklaması) yazılmaz: tarayıcı bunları `x-lvm-background` başlığıyla işaretler. Bu yalnız okumalar için ve
  yalnız panel oturumu için geçerlidir; değişiklikler ve API anahtarıyla yapılan okumalar her zaman yazılır.

Her satır okunur bir cümle olarak gösterilir: *"ayse@ornek.com · Sunucuyu yeniden başlatır · Tamam ·
POST /servers/…/reboot · 142 ms · 203.0.113.7 · Chrome · Windows"*. Kişiye tıklamak yalnız onun
işlemlerini, IP'ye tıklamak o adresten gelenleri gösterir. Tarih aralığı, tür (değişiklik, sayfa,
yöntem) ve sonuç (başarılı, hatalı) süzgeçleri vardır. **CSV indir** süzgece uyan en çok 100 000
satırı Excel'in açtığı UTF-8 CSV olarak verir; indirme denetim kaydına yazılır.

**Gizli bilgiler hiçbir zaman yazılmaz.** Gövdedeki adı parola, anahtar (`key`, `apiKey`,
`privateKey`), jeton, gizli değer (`secret`), kod (`code`, `otp`, `totp`), kart, CVC, IBAN, çerez,
yetkilendirme başlığı, imza veya tuz olan her alan `***` olarak kaydedilir. Hangi adla gelirse gelsin
bir PEM özel anahtarı ya da SSH anahtarı da maskelenir. 300 karakterden uzun metinler kısaltılır,
derin veya çok geniş veri özetlenir; satırın ayrıntısı 8 KB'ı geçerse gövde yazılmaz. Sağlık
denetimleri, ölçümler ve canlı olay akışı kaydedilmez.

Başkası adına oturum açılmışken yapılan işlemler **Kullanıcı adına** etiketiyle, API anahtarıyla
yapılanlar **API anahtarı** etiketiyle gösterilir.

## Konsol kayıtları

**Konsol oturumlarını kaydet** açıkken açılan her konsol oturumu kaydedilir:

- Konsol ağ geçidi VM'den gelen her WebSocket çerçevesini zamanıyla birlikte gzip ile sıkıştırılmış
  tek bir dosyaya yazar: `/recordings/<kimlik>.lvmrec.gz` (`console_recordings` Docker birimi).
  Biçim: `LVMREC1\n`, JSON başlık satırı, ardından kayıtlar (yön `S`/`C`, milisaniye, çerçeve
  türü, uzunluk, veri).
- **Klavye ve fareyi de kaydet** açıksa tarayıcıdan giden çerçeveler de yazılır. Bu, konsolda yazılan
  her şeyi, işletim sistemi parolaları dahil, saklar. Yalnız gerçekten gerekiyorsa açın.
- Bir kayıt `CONSOLE_RECORDING_MAX_MB` (varsayılan 1024 MB, sıkıştırılmamış) sınırına ulaşınca kayıt
  durur, oturum sürer; kayıt **RECORDING_LIMIT** nedeniyle işaretlenir.
- Kayıt dosyası açılamazsa (birim yazılamıyorsa) oturum **açılmaz** (`CONSOLE_RECORDING_FAILED`):
  kaydedilmesi istenen bir oturum kayıtsız yürümez.
- **Kişiye kaydedildiğini göster** açıksa (varsayılan) konsol sayfası oturumun kaydedildiğini ve
  klavyenin de kaydedilip kaydedilmediğini söyler. Bunu kapatırsanız KVKK/GDPR aydınlatma
  yükümlülüğünü başka yoldan yerine getirmeniz gerekir.

**Konsol kayıtları** sekmesi kim, hangi VM, ne zaman, ne kadar sürdü, kaç bayt ve nasıl bittiğini
listeler. **Oynat**, kaydı tarayıcıda açar: ekran noVNC ile, gönderildiği hızla (0.5×–16×) yeniden
çizilir; **Boşlukları atla** uzun bekleyişleri 1,5 saniyeye indirir; konum çubuğuyla ileri geri
gidilir. Klavye kaydı olan oturumlarda yazılanlar, tuş birleşimleri (`[Ctrl+c]`), tıklamalar ve
yapıştırılan metin zamanlarıyla yanda akar; birine tıklamak o ana gider. Her izleme
(`console.recording_viewed`) ve silme (`console.recording_deleted`, `settings.manage` ister) denetim
kaydına yazılır. Yarıda kalmış bir kayıt da (ağ geçidi durduysa) açılabildiği yere kadar oynatılır.

## Saklama süreleri

Worker günde bir kez (başlangıçtan 10 dakika sonra ilk kez) süresi dolanları siler. Gün değeri `0`
süresiz saklar.

| Ayar | Varsayılan |
|---|---|
| Etkinlik kaydı | 180 gün |
| Denetim kaydı | 0 (süresiz) |
| Konsol kayıtları | 30 gün (dosya ve satır birlikte) |

## Yedekleme ve disk

Konsol kayıtları veritabanında değil `console_recordings` Docker biriminde durur; veritabanı yedeği
onları içermez. Saklanmaları gerekiyorsa birimi ayrıca yedekleyin
(`docker run --rm -v lightning-vm_console_recordings:/r -v "$PWD":/b alpine tar czf /b/recordings.tgz -C /r .`).
Bir saatlik metin ağırlıklı bir oturum genellikle birkaç MB tutar; sürekli değişen bir grafik masaüstü
çok daha büyük olabilir.

## API

`GET /admin/request-log`, `GET /admin/request-log/export`, `GET|PUT /admin/settings/logging`,
`GET /admin/console-recordings`, `GET /admin/console-recordings/:id/file`,
`DELETE /admin/console-recordings/:id` ve panelin sayfa bildirimi `POST /activity/view`. Ayrıntılar
panelin **API başvurusu** sayfasındadır.
