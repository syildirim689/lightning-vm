# Sunucu oluşturma, işlemler ve uzlaştırma

Bu sayfa akışı VMware (vCenter) üzerinden anlatır; `CloneVM_Task` gibi adlar oraya aittir. Diğer altı platformda aynı
adımlar o platformun adaptörüyle yürür ve "VMware Tools" yerine o platformun misafir ajanı okunur. Platformların
farkları: README'deki "Platform kapsamı" tablosu ve her platformun kendi belgesi.

## Akış
1. **Yetki ve doğrulama (API):**
   - kullanıcı oturumu;
   - Idempotency-Key başlığı (zorunlu);
   - paket veya özel kaynak, imaj, proje ve SSH anahtarları sunucu tarafında doğrulanır; paketin ya da kuralın
     [türü](catalog.md#sunucu-türleri) etkin olmalı, ayrılmış (dedicated) ise konumun sözü tutulabilmelidir
     (`GUARANTEE_NOT_ENFORCED`); sanal veri merkezinde ayrılmış paket reddedilir;
   - konumun bağlantısı sunucu oluşturabilmelidir: keşifte `cloneFromImage` yeteneği görülmüş olmalıdır (VMware'de
     bu vCenter ve şablondan kopyalama yetkisi demektir); yoksa `PROVISIONING_NOT_SUPPORTED`.
2. **Kısa bir transaction** (dış çağrı yapılmaz):
   - kullanıcı satırı, ardından havuz satırı `FOR UPDATE` ile kilitlenir;
   - kota kontrol edilir (`QUOTA_EXCEEDED`);
   - kapasite kontrol edilir (`CAPACITY_EXHAUSTED`); ayrılmış sunucu havuzun oranlarıyla ağırlıklanır
     ([catalog.md](catalog.md#kapasitede-ayrılmış-sunucu)), kota ham boyutla sayılır;
   - paketin ya da kuralın türü, etkinliği ve ayrılmış sunucunun sözü, havuz satırı kilitliyken bir kez daha okunur;
   - boş bir IP seçilir (`IP_EXHAUSTED`);
   - sunucu (türü ve ayrılmış olup olmadığıyla: `type_key`, `dedicated`), IP ataması ve işlem kaydı (`operations`)
     yazılır.
3. **Kuyruğa alma:** BullMQ işinin kimliği işlem kimliğiyle aynıdır. Kuyruğa eklenemezse worker'ın
   kurtarma taraması işi PostgreSQL'den bulup kuyruğa ekler.
4. **Worker adımları** (her biri `operations.step` alanına yazılır):
   - **`clone`:** şablondan kopyalanır (`CloneVM_Task`). Aynı anda CPU, RAM, disk büyütme, ağ kartı
     ve cloud-init özelleştirmesi (`CustomizationCloudinitPrep`, vSphere 7.0 U3+) uygulanır.
     VMware görev kimliği beklemeye başlamadan önce kaydedilir. Ayrılmış sunucuda aynı isteğe hipervizör
     ayırması da eklenir ([aşağıda](#ayrılmış-sunucunun-ayırması)).
   - **`power_on`:** VM açılır.
   - **`readiness`:** hazır olma ölçütleri beklenir (aşağıda).
5. **Sonuç:** sunucu `ready`, işlem `succeeded` olur.

## Hazır olma ölçütü
VM'nin açık olması, işletim sisteminin hazır olduğu anlamına gelmez. Sunucu **hazır** sayılabilmesi
için şu üçünün birlikte doğru olması gerekir:
- VMware güç durumu `poweredOn`;
- misafir işletim sisteminde VMware Tools çalışıyor;
- misafir, cloud-init ile atanan IP adresini VMware'e bildiriyor. Bu, ağ yapılandırmasının
  uygulandığını ve cloud-init'in çalıştığını gösterir.

Panel bu üçünü ayrı ayrı gösterir: güç durumu, "işletim sistemi hazır değil" ve hata.

SSH (22) erişimi bu ölçüte dahil değildir. Panel sunucusunun müşteri ağına yol bulması gerekmez;
bu kontrol ileride isteğe bağlı olarak eklenebilir.

## Ayrılmış sunucunun ayırması
Yalnızca sunucu satırında `dedicated` olan sunucu için çalışır (sipariş anında yazılır, sonradan değişmez); paylaşımlı
sunucunun isteğine hiçbir alan eklenmez. Garanti sınıfları ve hangi platformda ne anlama geldiği:
[catalog.md](catalog.md#sunucu-türleri).

- **İstek:** worker, kopya (`/v1/vm/clone`: oluşturma ve yeniden kurulum) ve boyut değişikliği (`/v1/vm/resize`)
  isteğine `reserve: true` ekler. vCenter'da ek olarak `cpuReservationMhz` gider: vCPU sayısı × havuzun hostlarının
  (`compute_moref` altındaki hostlar, `vmware_hosts.cpu_mhz`) en yavaş saat hızı. Bellek için belleğin tamamı
  ayrılır. Boyut değişikliğinde ayırma yeni boyuta göre aynı çağrıda yeniden yazılır; küçülen bir sunucuda eski büyük
  ayırma kalmaz. Hyper-V `Set-VMProcessor -Reserve 100` çalıştırır; diğer platformların adaptörleri iki alanı yok
  sayar. vCenter ve Hyper-V adaptörü ayırmayı yazamazsa çağrıyı başarısız bitirir (örneğin `reserve` var, `cpuReservationMhz`
  yok: `INVALID_REQUEST`); VM'i ayırmasız oluşturmaz.
- **Hız bilinmiyorsa:** vCenter'da hostların işlemci hızı keşifte okunmamışsa işlem `INVENTORY_STALE` ile durur
  (yeniden denenmez); bağlantıyı yeniden keşfedin. Oluşturmada kopyadan önce, boyut değişikliğinde, geri dönüşte ve geri
  yüklemede sunucu durdurulmadan önce durur. Yeniden kurulumda kontrol eski VM silindikten sonra, yeni kopyadan önce
  yapılır; bu durumda sunucu VM'siz `error` durumunda kalır.
- **Okuyup doğrulama (yalnız vCenter):** worker adaptörün yanıtına güvenmez. Sunucu açılmadan önce `/v1/vm/details`
  ile `cpu.reservationMhz` ve `memory.reservationMb` okunur. Biri eksikse aynı boyut ayırmayla bir kez daha yazılır ve
  yeniden okunur; hâlâ eksikse işlem `RESERVATION_NOT_APPLIED` ile biter. Kontrol şu noktalarda çalışır:
  - oluşturma ve yeniden kurulumda kopyadan sonra, firewall ve açılıştan önce (adım `clone`);
  - boyut değişikliğinde, sunucu yeniden açılmadan önce;
  - anlık görüntüye dönüşte ve yedekten geri yüklemede, sunucu yeniden açılmadan önce (geri dönüş ya da geri yükleme
    VM'i ayırmasız bırakabilir).

  Kontrol tekrar çalıştırılabilir: ayırma yerindeyse hiçbir şey değiştirmez; önceki bir denemeden kalan görev
  kimliği önce beklenir ve atılır, böylece onarım adımının sonucuyla karıştırılmaz.
- **Onay kaydı:** `servers.reserved_at`, ayırmanın onaylandığının kanıtıdır: vCenter'da geri okunduğunda, Hyper-V'de
  ayırmayı yapan çağrı başarıyla bittiğinde dolar. Yeniden kurulum, boyut değişikliği, geri dönüş ve geri yükleme
  değişiklikten önce siler. Müşteri `guarantee` değerini ancak dolduktan sonra görür; o zamana kadar
  `guaranteePending` `true`'dur ([catalog.md](catalog.md#müşteri-ne-görür-ne-zaman)).
- **`RESERVATION_NOT_APPLIED` sonrası:** hata kalıcıdır, otomatik yeniden denenmez ve hiçbir şey geri alınmaz.
  - *Oluşturma, yeniden kurulum:* sunucu açılmaz, `error` durumuna geçer; VM, IP ve kapasite yerinde kalır. "Yeniden
    dene" kontrolü baştan yapar (VM zaten vardır, yeniden kopyalanmaz).
  - *Boyut değişikliği:* VM yeni boyuttadır, bu yüzden boyut ve fiyat olduğu gibi kalır (geri alınmaz); sunucu
    çalışıyorsa yeniden açılır. "Yeniden dene" fiyatı ve kapasiteyi yeniden işlemez; aynı boyutu ve ayırmayı yeniden
    yazıp kontrolü tekrarlar.
  - *Geri dönüş, geri yükleme:* VM değişmiştir; sunucu çalışıyorsa yeniden açılır, işlem başarısız görünür.

  Müşteriye ve personele olağan "işlem başarısız" bildirimi gider; personel panosunda "işlem kararınızı bekliyor"
  uyarısı (`OPERATIONS_NEED_DECISION`) çıkar. Uyarı, sunucuda sonradan başarıyla biten bir işlem olunca kalkar; o
  işlem ayırmayı onaylamış olmaz.
- **Panel dışında değişen ayırma izlenmez:** uzlaştırma (aşağıda) ayırmayı karşılaştırmaz; kontrol yalnızca yukarıdaki
  işlemlerin içinde çalışır.
- **Hyper-V:** ayırma çağrısı kopya ve boyut değişikliği betiğinin içindedir, başarısız olursa işlem başarısız olur.
  Okuyup doğrulama yoktur. Denetim noktasına dönüşte ayırma yeniden uygulanmaz ve okunmaz ([hyperv.md](hyperv.md#ayrılmış-sunucular)).

## Güvenilirlik kuralları
- **Doğruluk kaynağı:** PostgreSQL'dir. Redis/BullMQ yalnızca işlem kimliğini taşır.
- **Idempotency:** aynı anahtar ve aynı istek aynı sonucu döndürür. Çift tıklamada iki istek de
  aynı sunucuyu döndürür (test edildi). Aynı anahtarla farklı bir istek `IDEMPOTENCY_MISMATCH` alır.
  Tarayıcı anahtarı yalnızca ağ hatasında saklayıp tekrar kullanır.
- **İkinci VM oluşmaz:** VM'nin adı `lvm-<sunucu kimliği>` biçimindedir ve VM'ye
  `lightning.server-id` etiketi eklenir. Adaptör klonlamadan önce bu adı arar; varsa mevcut VM'yi
  döndürür. vCenter da aynı klasörde aynı adı reddeder (`DUPLICATE_NAME`), bu durumda worker VM'yi
  adından bulur. Böylece ağ zaman aşımından sonra yapılan yeniden deneme ikinci bir VM oluşturamaz.
- **Kayıtlı görev:** worker yeniden başlarsa kayıtlı görevi beklemeye devam eder. Platform görevi artık
  tanımıyorsa (`TASK_NOT_FOUND`) bu, işin bittiğini göstermez: sonuç okunabiliyorsa gerçek nesneden okunur (VM var mı,
  güç durumu istenen mi, snapshot listede mi); okunamıyorsa kayıtlı görev kimliği silinir, adım yeniden denenebilir
  olarak başarısız sayılır ve sonraki denemede baştan verilir. Buraya gelen her adım ya yinelenmesi güvenli bir
  adımdır ya da önce neyin var olduğuna bakar.
- **Yeniden deneme:** en çok 6 deneme, üstel bekleme (5 sn'den başlayarak). Kalıcı hatalar hemen
  başarısız sayılır ve tekrar denenmez: `INVALID_LOGIN`, `PERMISSION_DENIED`, `WRITE_RESTRICTED`,
  TLS hataları, şablon veya ağ yok, `INSUFFICIENT_RESOURCES` ve benzerleri.
- **Süre sınırı:** her işlemin bir son tarihi vardır (oluşturmada 45 dk). Süre, **henüz başlatılmamış** adımı
  durdurur: işlem `TIMEOUT` ile başarısız olur ve yaptıkları geri alınır. Platformda **sürmekte olan** bir görev ise
  süre dolunca yarıda bırakılmaz (worker bir platform görevini iptal edemez): sonucunu söyleyene kadar, son tarihten
  sonra en çok `TASK_OUTCOME_HOURS` saat (varsayılan 6) beklenir.
- **Sonucu bilinmeyen işlem (`OUTCOME_UNKNOWN`):** görev o sürenin sonunda hâlâ sürüyorsa ya da sonucu artık
  sorulamıyorsa işlem `OUTCOME_UNKNOWN` ile biter ve **hiçbir şey geri alınmaz**: fiyat, fatura ve disk kaydı işlemin
  yazdığı gibi kalır, görev kimliği saklanır, personele olağan "işlem başarısız" bildirimi gider. Eskiden bu durumda
  işlem `TIMEOUT` ile bitiyor, fiyat ve fatura geri alınıyor, görev ise platformda değişikliği yine de yapıyordu.
  Personel sunucuya platformda bakar; "Yeniden dene" saklanan görevin sonucunu okur, adımı ikinci kez başlatmaz.
- **İptal:** devam eden bir oluşturma iptal edilebilir. Worker adımlar arasında iptali kontrol eder,
  yaptıklarını geri alır (VM'yi siler, IP'yi bırakır) ve işlemi `cancelled` olarak işaretler.
- **Geri yüklemeden sonra bekletme:** panel eski bir yedekten geri yüklendiyse, bir yönetici serbest bırakana kadar
  hiçbir işlem başlatılmaz ve açık işlemler yeniden kuyruğa alınmaz; işlem başlatan rotalar `409 RESTORE_HOLD` döner
  ve uzlaştırma yalnızca bulgu yazar ([operations.md](operations.md#geri-yüklemeden-sonra-bekletme)).
- **Kurtarma:**
  - açık kalmış ama kuyrukta işi olmayan işlemler her dakika yeniden kuyruğa alınır;
  - çöken worker'ın işini BullMQ "stalled job" mekanizması geri verir;
  - adımlar idempotenttir; daha önce yapılmış bir adım tekrarlanmaz.
- **Tek işlem kuralı:** bir sunucuda aynı anda tek bir açık işlem olabilir. Bunu veritabanındaki
  tekil indeks sağlar (`OPERATION_IN_PROGRESS`).
- **Kısmi başarısızlık:** oluşturma yarıda kalırsa sunucu `error` durumuna geçer, rezervasyonu ve
  IP'si korunur. Yönetici işlemi "Yeniden dene" ile kaldığı adımdan sürdürebilir ya da sunucu
  silinebilir. Başarısız bir boyut değişikliğinin yeniden denenmesi, sunucu o işlemden sonra değiştiyse (başka bir
  boyut değişikliği) `409 SERVER_CHANGED` ile reddedilir; yeni bir boyut değişikliği istenir. Ayırma yapılamayan
  ayrılmış sunucunun oluşturması da aynı yoldan ilerler (`RESERVATION_NOT_APPLIED`, yukarıda).

## Silme ve kaynakların bırakılması
Silme, sunucu adının aynen yazılmasını ister. Kilitli sunucu silinmez (`SERVER_LOCKED`).

**Bekleme süresi.** Ayarlar → Sunucular'da bir bekleme süresi tanımlıysa (varsayılan 24 saat; 0 kapatır), hazır
durumdaki bir sunucu hemen silinmez: kapatılır, `deleteAt` zamanı yazılır ve sahibine bildirilir. Süre dolana kadar
"geri al" ile vazgeçilebilir; süre 6 saat ve üzeriyse bitmeden iki saat önce bir hatırlatma gider. Süre dolunca
silmeyi zamanlayıcı başlatır. Bu arada kilitlenen sunucu silinmez ve zamanı iptal edilir. İstek `now: true` ile
gelirse bekleme atlanır. Birden çok sunucuyu tek seferde silmek yalnızca bekleme süresini başlatır; süre kapalıysa
toplu silme reddedilir. Hazır olmayan (hata durumundaki, kurulumu süren) sunucu beklemeden silinir; süren bir
kurulum önce iptal edilir.

Silme işleminde worker sırasıyla:
1. VM'yi kapatır ve siler;
2. platformda VM'nin artık **olmadığını doğrular**;
3. ancak bundan sonra IP atamasını kaldırır (adresler havuzun karantina süresini bekler), ters DNS kayıtlarını ve
   sunucunun yedeklerini siler, uygulama lisansını havuza geri verir ve sunucuyu `deleted` yapar. Rezerve kapasite de
   böylece serbest kalır.

Adaptör, adı `lvm-` ile başlamayan bir VM'yi hiçbir koşulda silmez (`NOT_MANAGED`).

## Güç işlemleri
| İşlem | VMware çağrısı | Not |
|---|---|---|
| Aç | PowerOnVM_Task | |
| Düzgün kapat | ShutdownGuest | VMware Tools gerekir (`TOOLS_NOT_RUNNING`) |
| Zorla kapat | PowerOffVM_Task | Arayüzde açık onay ister |
| Reset | ResetVM_Task | Arayüzde açık onay ister |

## Uzlaştırma (reconciliation)
Worker her 5 dakikada bir (`RECONCILE_MINUTES`) ve yönetici istediğinde panel kayıtlarını, kaynak havuzu olan her
bağlantıdaki (vCenter ve diğer altı platform) `lvm-*` VM'lerle karşılaştırır. Aynı anda tek bir uzlaştırma çalışır (Redis kilidi).
- **VM yok:** `vm_missing` bulgusu açılır ve sunucu `missing` durumuna geçer. VM yeniden görünürse
  bulgu kapanır ve sunucu `ready` durumuna döner.
- **Güç durumu farklı:** `power_drift` bulgusu açılır ve kayıt düzeltilir.
- **Platform kaydı olmayan `lvm-*` VM:** `orphan_vm` bulgusu açılır.
- **VM başka bir kimlik altında:** sunucunun adını taşıyan VM, kayıttakinden farklı bir kimlikle listeleniyorsa
  (panel dışında silinip geri getirilmiş, ya da panelin veritabanı bir yeniden kurulumdan eski) kayıt o VM'in
  kimliğine çekilir ve `vm_id_changed` bulgusu yazılır. Proxmox'ta bu önemlidir: boşalan VM numarası başka bir VM'e
  verilebilir ([proxmox.md](proxmox.md#vm-numaraları-ve-sunucu-kimliği)).
- **Geri yükleme beklemesinde:** uzlaştırma bulguları yazar ama sunucu kayıtlarını değiştirmez.

Uzlaştırma **hiçbir şeyi kendiliğinden silmez.** Rezervasyonlar da kendiliğinden bırakılmaz;
karar yöneticiye aittir.

## cloud-init
- **Metadata:** `instance-id`, ana bilgisayar adı ve ağ yapılandırması (netplan v2): statik IP/prefix,
  varsayılan rota ve DNS.
- **User data:** ana bilgisayar adı, müşterinin SSH açık anahtarları ve `ssh_pwauth: false`.
- **Gizlilik:** bu veriler adaptör ve worker loglarına yazılmaz. SSH açık anahtarları gizli değildir;
  sipariş anında sunucu kaydına kopyalanır.
- **Şablonun gereksinimleri:** şablonda cloud-init ve VMware Tools (open-vm-tools) kurulu olmalı ve
  en az bir ağ kartı bulunmalıdır.

## Sunucunun ömrü boyunca yapılabilenler
Hepsi aynı işlem kaydı, tek-açık-işlem kuralı ve yeniden deneme mantığıyla çalışır. Platform sütunu için README'deki
tabloya bakın; burada yalnızca VMware dışında olmayanlar işaretlendi.

- **Yeniden kurulum:** kaydedilen imajdan yeni bir VM; adresler, anahtarlar ve firewall'lar aynı kalır, isteğe bağlı
  yeni anahtar ve parola verilir. Eski VM önce silinir; kopyalama adımı başladıktan sonraki bir yeniden deneme bir daha
  silmez. Eski diskteki uygulamanın lisansı havuza döner. Sunucunun türü ve ayrılmış olup olmadığı sunucu satırından
  gelir; ayrılmış sunucuda yeni VM ayırmayla kopyalanır ve doğrulanır ([yukarıda](#ayrılmış-sunucunun-ayırması)).
- **Boyut değiştirme:** paket ya da özel boyut, yalnızca sunucunun kendi türünde (`TYPE_CHANGE_NOT_SUPPORTED`).
  Ayrılmış sunucunun ayırması yeni boyuta göre yeniden yazılır; kapasiteye yalnızca artış, ağırlığıyla sayılır. Türü
  pasife alınmış bir sunucuyu müşteri panelin boyut penceresinden değiştiremez ([catalog.md](catalog.md#bilinen-sınırlar)).
  Disk yalnızca büyür. Misafirin içindeki bölüm ve dosya sistemi panel
  tarafından büyütülmez: imajdaki cloud-init bunu sonraki açılışta yapıyorsa (growpart / resize_rootfs, çoğu bulut
  imajında varsayılan) büyür. Bu davranış denenmedi. Faturalandırma açıksa fark gün hesabıyla faturalanır
  ([billing.md](billing.md)).
- **Kopyalama:** müşterinin bir sunucusunun, diskiyle birlikte, aynı konumda yeni ad, adres ve anahtarlarla kopyası.
  oVirt'te yoktur (kopya yalnızca şablondan çıkar). Kopya yeni bir siparişle aynı yoldan geçer: türü seçilen paketten
  gelir, kaynak sunucudan değil.
- **Snapshot, ek disk, güç zamanlaması:** her platformda. Ek disk eklemede yeniden deneme ikinci bir disk eklemez:
  önceki çağrının sonucu bilinmiyorsa worker önce VM'de, hiçbir kaydın sahiplenmediği, istenen boyutta bir disk arar ve
  onu benimser.
- **Yedek ve geri yükleme, kişisel imaj, ISO takma, özel ağ, firewall:** yalnız VMware.
- **Taşıma ve host boşaltma (yalnız VMware, vCenter):** personel bir sunucuyu durdurmadan başka bir hosta ya da veri
  deposuna taşır (vMotion, Storage vMotion), ya da bakım öncesi bir hosttaki tüm panel sunucularını boşaltır: her biri
  aynı kümede en az panel sunucusu olan hosta gider. Hostlar ve yerleşim son envanter keşfinden okunur.
- **Kilit:** sahibi sunucuyu kilitleyebilir. Kilitliyken silme, zorla kapatma, reset, snapshot'a dönme, yeniden kurulum,
  boyut değiştirme ve yedekten geri yükleme reddedilir (`SERVER_LOCKED`).
- **Başka hesaba devretme:** sahibi sunucuyu bir e-posta adresine teklif eder; karşı hesap bir hafta içinde kabul
  ederse sunucu aboneliğiyle birlikte geçer. Eski sahibin firewall'ı ya da özel ağı bağlıysa, ödenmemiş faturası ya da
  süren bir işlemi varsa devredilmez. Snapshot'lar, yedekler ve ek diskler sunucuyla gider. Önceki sahibin sunucuda
  bıraktıkları devirde temizlenir: kayıtlı SSH anahtarları ve root parolası, etiketler, notlar, güç zamanlamaları,
  zamanlanmış silme, güncelleme izleme; abonelikte **dönem sonunda iptal** kaydı silinir, **otomatik yenileme**
  varsayılana (açık) döner ve faturalamanın "silinecek" işareti kalkar. Önceki sahibin açık konsolları kapanır,
  devirden önce aldığı konsol bileti reddedilir. Önceki sahibin, devir sırasında yolda olan bir isteği (zamanlama,
  silme, yeniden kurulum, özel ağ) devrin bitmesini bekler ve `404` alır; yeni sahibin sunucusuna yazılmaz.
  Yetkili personel bir sunucuyu beklemeden taşıyabilir; aynı temizlik uygulanır.
- **Devralma (içe aktarma):** Yönetim → Sunucular → İçe aktar. Keşfedilen envanterdeki bir VM, bir müşterinin sunucusu
  olur: çalışmaya devam eder, yönetilen adı (`lvm-<sunucu kimliği>`) alır, boyutu platformdan okunur, adresi verilirse
  konumun IP havuzundan kaydedilir. Sunucu varsayılan türü alır ve hiçbir zaman ayrılmış olmaz: hipervizörde bir şey
  ayrılmamıştır, kapasitede de ham boyutuyla sayılır.
- **IPv6:** IP havuzunda önek varsa sunucuya o önekten bir adres de verilir ([ip-management.md](ip-management.md)).
- **Grafikler ve ölçümler:** VMware ve Proxmox'ta kullanım geçmişi gösterilir; diğer platformlarda grafikler boş gelir.

## Tek başına ESXi
vCenter yoksa klonlama ve şablon da yoktur; panel kendi yolunu kullanır (`services/vmware/esxi.go`):
- **İmaj:** Katalog → İşletim sistemi imajları → *Hazır imaj indir*. Panel, Ubuntu bulut imajını (OVA) indirir, yayıncının
  SHA-256 listesine göre denetler ve host'a `lvm-img-<imaj kimliği>` adlı kapalı bir VM olarak koyar. Bu VM açılmamalı,
  snapshot alınmamalı ve değiştirilmemelidir; imaj silinince VM de silinir.
- **Sunucu:** imajın diski `[datastore] lvm-<sunucu kimliği>/` klasörüne kopyalanır, VM bu diskin çevresinde oluşturulur,
  disk istenen boyuta büyütülür, misafir cloud-init verisini `guestinfo` üzerinden alır (cloud-init 21.3+).
- **Yarıda kalma:** kopyanın sonucu bilinmiyorsa disk baştan kopyalanır; VM oluşmuşsa o kullanılır. VM'i hiç oluşmamış bir
  sunucu silinince klasörü de silinir; klasörü kullanan kayıtlı bir VM varsa silinmez.
- **Yok:** ayrılmış (VDS) sunucu, sunucudan kopya, kişisel imaj, taşıma, firewall. Ücretsiz ESXi lisansında API salt
  okunur olduğu için oluşturma da yoktur.

## Henüz yok
- Çalışan bir sunucuya sonradan ek IP ekleme.
- VMware dışındaki platformlarda konsol, firewall, yedek, ISO, özel ağ ve taşıma.

## Gerçek ortam kabul testleri (henüz yapılmadı)
1. vCenter 7.0 U3+ / 8 üzerinde Ubuntu cloud-init şablonundan oluşturma:
   - IP, ana bilgisayar adı ve SSH anahtarı doğru uygulanıyor mu?
   - Hazır olma ölçütü ne zaman sağlanıyor?
2. Klonlama sırasında worker ağının kesilmesi: ikinci VM oluşmamalı.
3. Klonlama sırasında worker'ın yeniden başlatılması: kayıtlı görevden devam etmeli.
4. Kotası veya yetkisi kısıtlı bir servis hesabıyla `PERMISSION_DENIED` hemen başarısız olmalı.
5. Datastore dolduğunda `INSUFFICIENT_RESOURCES` görünmeli.
6. VMware Tools'u olmayan bir şablonda düzgün kapatma `TOOLS_NOT_RUNNING` vermeli.
7. Dağıtık port group (DVS) ile ağ bağlantısı çalışmalı.
8. Silmeden sonra VM ve diskleri datastore'dan kalkmalı.
9. vCenter'da elle silinen bir VM uzlaştırmada `vm_missing` olarak görünmeli.
10. Ayrılmış sunucu (vCenter): kopyadan sonra VM'in CPU ve bellek rezervasyonu istenen değerde mi? Boyut büyütüp
    küçültünce ayırma yeni boyuta iniyor ve çıkıyor mu? Rezervasyonu elle düşürülmüş bir VM'de geri dönüş ya da
    boyut değişikliği onu onarıyor mu, onarılamayınca `RESERVATION_NOT_APPLIED` geliyor mu? (`vcsim` kopyada
    rezervasyonu taşımadığı için bu yalnızca gerçek vCenter'da görülür.)
11. Ayrılmış sunucu (Hyper-V): kopya ve boyut değişikliğinden sonra `Get-VMProcessor` çıktısında `Reserve` 100 mü?
    Denetim noktasına dönüşten sonra ne oluyor?
12. Hostların `cpu_mhz` değeri okunmamış bir vCenter bağlantısında ayrılmış sunucu siparişi `INVENTORY_STALE` ile
    mi duruyor (VM oluşmadan)?
