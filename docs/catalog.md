# Kaynak havuzları, paketler, özel kaynak kuralları, IP havuzları ve kotalar

## Kaynak havuzu
Kaynak havuzu **fiziksel kaynak üretmez.** Keşfedilmiş bir bağlantıdaki mevcut kapasitenin bir
kısmını satışa veya kullanıma açar. Bir havuz şunlardan oluşur:
- bir küme veya tek bir host;
- bir veya daha fazla datastore;
- bir ağ (port group, VLAN ile);
- kaynak türü başına fazla tahsis (overcommit) oranları ve ayrılan paylar.

Bu öğelerin hepsi bağlantının keşfedilmiş envanterinde bulunmalıdır (`NOT_IN_INVENTORY`).

### Kapasite katmanları (ayrı ayrı gösterilir)
| Katman | CPU | RAM | Depolama |
|---|---|---|---|
| Fiziksel toplam | hostların fiziksel çekirdekleri (hyper-thread sayılmaz) | hostların RAM toplamı | seçilen datastore'ların kapasitesi |
| Yönetim ve güvenlik payı | fiziksel × `reserve_cpu_pct` | fiziksel × `reserve_memory_pct` | fiziksel × `reserve_storage_pct` |
| Satışa açılan | (fiziksel − pay) × **CPU oranı** | (fiziksel − pay) × **RAM oranı** | (fiziksel − pay) × **depolama oranı** |
| Rezerve | platformun oluşturduğu, silinmemiş sunucular (büyütülmekte olan, büyüyeceği boyutla; ayrılmış tür [ağırlığıyla](#kapasitede-ayrılmış-sunucu)) | aynı | aynı |
| Gerçek kullanım | o hostlardaki mevcut VM'lerin vCPU toplamı (şablonlar hariç) | VM'lerin RAM toplamı | yazılmış ve thin olarak tahsis edilmiş alan ayrı ayrı |
| Kalan satılabilir | satışa açılan − kullanım − rezerve (0'ın altına inmez) | aynı | satışa açılan − tahsis edilen − rezerve |

**Oranlar:**
- **CPU:** CPU fazla tahsisi RAM ve diskten ayrı tutulur (varsayılan 4x, en çok 32x).
- **RAM:** 1x önerilir (en çok 4x); RAM fazla tahsisi performans sorununa yol açar.
- **Depolama:** thin disk varsayımıyla ayarlanır (1x–10x).

**Thin provisioning ve gerçek boş alan farkı:**
- Mevcut VM'lerin henüz yazılmamış (uncommitted) alanı "tahsis edilmiş" olarak sayılır.
- Gerçek boş alan ayrıca gösterilir.
- Gerçek boş alan güvenlik payının altına düşerse `STORAGE_FREE_BELOW_HEADROOM` uyarısı çıkar.
- Tahsis edilen alan fiziksel kapasiteyi aşarsa `STORAGE_OVERPROVISIONED` uyarısı çıkar.

Mevcut VM'ler platform dışında oluşturulmuş olsa da kapasite tüketir; bu yüzden "kalan satılabilir"
hesabından düşülür. Bu temkinli bir varsayımdır.

### Diskler ve yük dengeleme
Havuz kartındaki **Diskler ve yük dengeleme** bölümü her datastore'un doluluğunu, ince disklere söz verilmiş miktarı, yeni
diske kalan yeri ve üzerindeki sunucuları gösterir (VMware'de birkaç dakikada bir ölçülür).

- **Yeni diskin yeri:** en çok boş yeri olan (varsayılan), boyuta en uygun (sığan en dar yer) ya da sırayla. Erişilemeyen,
  bakımdaki ve yeni sunucuya kapatılmış datastore seçilmez; disk sınırını aşan en son seçilir. Aynı anda kurulan sunucuların
  diskleri de hesaba katılır. Bir disk bölünmez.
- **Boşalt** (vCenter): datastore'daki panel sunucuları çalışırken diğerlerine taşınır.
- **Yük dengeleme** (vCenter; varsayılan kapalı): host CPU veya RAM sınırını seçilen süre boyunca aşarsa ya da datastore disk
  sınırını aşarsa bir sunucu taşınır veya taşıma önerilir. Hedef host taşımadan sonra sınırların en az 10 puan altında
  kalmalıdır; konumda aynı anda tek taşıma olur; taşınan sunucu iki saat (diski bir gün) yeniden taşınmaz. Kilitli, meşgul
  veya borçtan durdurulmuş sunucu taşınmaz. DRS açık kümede CPU/RAM'i DRS'e bırakın.
- **Sınırlar** Yönetim → VMware → Host sınırları'ndadır: varsayılan, host başına ya da seçilen hostlara toplu. Aşılınca
  personele bildirilir; konumun bütün hostları (ya da datastore'ları) aştıysa yeni sipariş alınmaz, yük sınırın 5 puan altına
  inince satış açılır. Personel yine oluşturabilir.
- **Tek başına ESXi'ler** çalışan sunucuyu birbirine aktaramaz; orada satış durur ve yeni diskin yeri seçilir.

## Özel kaynaklı sunucu kuralları
Her havuz için en fazla bir kural tanımlanır. Kural şunları belirler:
- vCPU, RAM ve disk için en az / en çok değerler ve artış adımları;
- vCPU başına izin verilen RAM aralığı;
- birim fiyatlar (aylık, vCPU, GB RAM ve GB disk başına) ve para birimi.

Sunucu tarafında şu hata kodları döner:
- `OUT_OF_RANGE`: aralık dışında;
- `INVALID_STEP`: artış adımına uymuyor;
- `RATIO_NOT_ALLOWED`: vCPU başına RAM izin verilen aralıkta değil;
- `MIN_ABOVE_MAX`: en az değer en çoktan büyük;
- `BELOW_IMAGE_MINIMUM`: disk, imajın en az disk boyutundan küçük.

Kuralın bir [sunucu türü](#sunucu-türleri) vardır (`typeKey`; verilmezse yeni kuralda varsayılan tür, var olan
kuralda kendi türü). Tür `shared` ise özel kaynak seçimi **fiziksel olarak ayrılmış işlemci garantisi değildir:**
vCPU'lar paylaşılan fiziksel çekirdeklerde çalışır ve sipariş ekranı bunu açıkça yazar (`Order.customNote`). Tür
`dedicated` ise bu not gösterilmez; yerine konumun gerçekten verdiği söz yazılır ([aşağıda](#sunucu-türleri)).

## Paketler ve imajlar
- **Paket:** vCPU, RAM, disk, aylık fiyat (isteğe bağlı saatlik fiyat), ISO 4217 para birimi,
  sunulduğu havuzlar (en az bir), izin verilen imajlar ve bir [sunucu türü](#sunucu-türleri) (`typeKey`) taşır.
- **İmaj:** bağlantının envanterindeki bir VM **şablonudur** (template). Şablon VMware tarafında
  hazırlanır.

### Paket boyutlandırma: kapasite, dengeli boyut, otomatik fiyat, sihirbaz

- **Paket formunda kapasite:** seçili her havuz için bu boyuttan kaç sunucu daha sığdığı ve ilk biten kaynak
  (CPU, RAM, disk) canlı görünür. Ayrılmış türde sayı, sunucunun aşırı tahsis oranı kadar fazla yer tutmasıyla
  hesaplanır.
- **Dengeli boyut:** havuzun boş CPU, RAM ve diskinin birlikte biteceği oran (vCPU başına RAM ve disk). Form, girilen
  vCPU için bu orana göre RAM ve disk önerir; tek tıkla uygulanır. Bu boyutta satılan paketler kaynak artığı
  bırakmaz.
- **Otomatik fiyat:** seçili havuzun [özel boyut kuralında](#özel-kaynaklı-sunucu-kuralları) birim fiyatlar varsa
  (vCPU, GB RAM, GB disk) aylık fiyat bunlardan hesaplanabilir ve boyut değiştikçe güncellenir. Fiyat elle
  yazılınca otomatik hesap kapanır.
- **Paket sihirbazı** (Katalog → Paketler → Paket sihirbazı): bir havuz seçilir. Sihirbaz 1 vCPU'dan başlayıp
  ikiye katlanarak seçilen en büyük boyuta kadar bir paket dizisi önerir.
  - Oran **otomatik** (dengeli) ya da **elle** (vCPU başına RAM ve disk) seçilir.
  - Fiyat birim fiyatlardan gelir: havuzun kuralındaki ya da sihirbaza girilen. Her satır elle düzenlenebilir.
  - Her satırda iki sayı görünür. **Tek başına:** boş kapasitenin tamamı o pakete verilirse kaç adet sığar.
    **Karışık:** kapasite seçili paketler arasında eşit bölünürse her birinden kaç adet sığar.
  - Seçilen paketler tek seferde oluşturulur.
  - Sayılar o anki boş kapasiteye göredir ve sunucu açıldıkça azalır.

## Sunucu türleri
Tür (VPS, VDS ya da sizin tanımladığınız), bir paketin ve özel kaynak kuralının hangi adla ve hangi **garanti
sınıfıyla** satıldığını söyleyen bir katalog kaydıdır. Yönetim: Ayarlar → Sunucular → Türler
([settings.md](settings.md#sunucu-türleri)). Paket ve özel kural bir türe bağlıdır. Sunucu, sipariş verildiği andaki
türü ve garanti sınıfını kendi satırında saklar; paketin türü sonradan değişse de bu değişmez.

### İki garanti sınıfı
| Sınıf | Anlamı | Kapasitede |
|---|---|---|
| `shared` (paylaşımlı) | Yalnızca bir etiket. Sunucu diğerleri gibi yerleştirilir, konumun fazla satış oranı geçerlidir. Hiçbir söz verilmez. | boyutu kadar |
| `dedicated` (ayrılmış) | Kapasiteden bire bir düşülür ve yalnızca sözün tutulabildiği konumlarda satılır (aşağıda). | boyutu × konumun oranı |

Sınıf adın değil bu iki değerin sonucudur: bir türe "VDS" demek hiçbir şeyi kendiliğinden ayırmaz. Panelin verdiği
söz, müşteriye gösterdiği iki cümleden ibarettir:
- `reserved`: "Bu sunucu için işlemci ve bellek hipervizörde ayrılmıştır." (vCenter ve Hyper-V.)
- `unshared`: "Bu konumda işlemci ve bellek fazla satılmaz (1:1)." (diğer platformlar.)

İşlemci çekirdeği sabitleme (pinning), fiziksel çekirdek, NUMA, hugepages ve host yerleşimi bu özelliğin parçası
değildir; panel bunları yapmaz ve vaat etmez.

### Yerleşik ve kendi türleriniz
- **Yerleşik:** `vps` (shared, varsayılan) ve `vds` (dedicated). Yerleşik türün garantisi değişmez ve tür silinmez
  (`TYPE_BUILTIN`); adı, açıklaması, simgesi, sırası ve durumu değişir.
- **Kendi türünüz:** anahtar (`key`) küçük harfle başlar, küçük harf, rakam ve tireden oluşur, 2–24 karakterdir ve
  sonradan değişmez. İki dilde ad (en çok 40 karakter), isteğe bağlı açıklama (en çok 300), on simgeden biri (`server`,
  `cpu`, `cloud`, `gamepad-2`, `hard-drive`, `zap`, `layers`, `rocket`, `boxes`, `database`), sıra (0–10000) ve
  durum girilir. Garanti verilmezse yeni tür `shared` olur. Aynı anahtar ikinci kez kullanılamaz (`key`: `NAME_TAKEN`).
- **Var olan veri:** yükseltmeden sonra bütün paketler, özel kurallar ve sunucular `vps` olur; hiçbiri ayrılmış
  sayılmaz. İçe aktarılan VM varsayılan türü alır ve hiçbir zaman ayrılmış olmaz: onun için hipervizörde bir şey
  ayrılmamıştır.
- **Varsayılan tür:** türü verilmeden oluşturulan paketler, özel kurallar ve içe aktarılan sunucular içindir. Her
  yerde çalışması gerektiği için etkin ve `shared` olmalıdır; pasif ya da `dedicated` yapılamaz, silinemez
  (`TYPE_IS_DEFAULT`).

### Yaşam döngüsü ve ret nedenleri
| Durum | Sonuç |
|---|---|
| Garanti değiştirmek | Bir paket, özel kural ya da sunucu (silinmiş olanlar dahil) türü kullanıyorsa `GUARANTEE_IN_USE`; yerleşik türde `TYPE_BUILTIN` |
| Pasif yapmak (emekliye ayırmak) | Türün paketleri ve özel kuralı müşteri kataloğundan ve sipariş sayfasından kalkar, sipariş reddedilir (paket: `packageId` `NOT_AVAILABLE`; özel kural: `poolId` `NO_CUSTOM_OFFERING`). Var olan sunucular etiketini ve garantisini korur |
| Pasif türü bir pakete ya da kurala vermek | `typeKey`: `NOT_AVAILABLE` (paketin zaten sahip olduğu tür hariç) |
| Silmek | Bir paket, özel kural ya da sunucu (silinmiş olan dahil) türü adlandırıyorsa `409 IN_USE`; o zaman pasif yapın. Yerleşik ve varsayılan tür silinmez |
| Ayrılmış türü sözü tutulamayan konuma bağlamak | Paket: `poolIds`: `GUARANTEE_NOT_ENFORCED`; özel kural: `typeKey`: `GUARANTEE_NOT_ENFORCED` |
| Sipariş | Ayrılmış tür, sözü tutulamayan konumda reddedilir: paket için `packageId`, özel boyut için `poolId`: `GUARANTEE_NOT_ENFORCED` |
| Sanal veri merkezi | Ayrılmış paket orada reddedilir (`packageId`: `NOT_AVAILABLE`); VDC içindeki sunucu hiçbir zaman ayrılmış olmaz |
| Boyut değiştirme | Yalnızca sunucunun kendi türündeki pakete ya da kurala; başkası `TYPE_CHANGE_NOT_SUPPORTED` (paket: `packageId`, özel boyut: `type`). VPS'ten VDS'e boyut değiştirmeyle geçilmez |
| Yeniden kurulum | Sunucu satırındaki türü ve sınıfı izler |
| Kopya | Yeni bir siparişle aynı kurallara tabidir: tür, kaynak sunucunun değil seçilen paketin türüdür |
| Havuz ayarını değiştirmek | Ayrılmış paketin, kuralın ya da canlı ayrılmış sunucunun dayandığı sözü bozan ya da türünü (`reserved` / `unshared`) değiştiren havuz isteği reddedilir: `cpuOvercommit`, `memoryOvercommit` ya da `computeMoref`: `GUARANTEE_IN_USE`. Aynı işlemci kaynağını kullanan yeni ya da değişen başka bir havuz da bu kapsamdadır |

Faturadaki metin değişmez; türün adı faturaya yazılmaz.

### Ayrılmış tür nerede satılabilir
Konumun (havuzun) verebileceği söz, bağlantısının türünden ve havuz ayarlarından çıkar:
1. Bağlantı `vcenter` ya da `hyperv` ise `reserved`: adaptör VM'e hipervizör ayırması yazar, fazla satış oranı ne
   olursa olsun.
2. Başka bir platformda `unshared`, yalnızca şu ikisi birden doğruysa: havuzun CPU ve RAM fazla satış oranı ikisi de
   tam 1 **ve** aynı bağlantıda aynı işlemci kaynağını (`compute_moref`: küme ya da host) kullanan başka bir havuz
   yok (etkin olsun olmasın).
3. Aksi halde söz yok (`null`): ayrılmış paket ya da kural bağlanamaz, sipariş verilemez, katalog o konumu ayrılmış
   paket için göstermez ve yönetici havuz kartında "Ayrılmış tür satılamaz" görür.

Gerçekte ne uygulandığı, platform platform:

| Platform | Söz | Gerçekte uygulanan | Konumdan aranan |
|---|---|---|---|
| vCenter | `reserved` | VM'e CPU rezervasyonu (MHz) ve belleğin tamamı için bellek rezervasyonu (`MemoryReservationLockedToMax`) yazılır. Kopyadan, boyut değişikliğinden, geri dönüşten ve geri yüklemeden sonra vCenter'dan **okunup doğrulanır** ([provisioning.md](provisioning.md#ayrılmış-sunucunun-ayırması), [vmware.md](vmware.md#ayrılmış-sunucular)) | yok |
| Hyper-V | `reserved` | `Set-VMProcessor -Reserve 100` (sanal işlemcilerin tamamı için yüzde 100 rezerv); bellek her sunucuda zaten sabittir (statik). **Okunup doğrulanmaz** ([hyperv.md](hyperv.md#ayrılmış-sunucular)) | yok |
| Proxmox VE, XCP-ng, oVirt, libvirt (KVM), Incus | `unshared` | VM'e hiçbir şey yazılmaz: adaptör `reserve` alanını yok sayar. Söz yalnızca konumun fazla satış yapmamasıdır | CPU ve RAM oranı 1; işlemci kaynağı başka havuzla paylaşılmıyor |
| Tek başına ESXi | yok (`null`) | Paylaşımlı (VPS) sunucu satılır; ayrılmış paket bağlanamaz, çünkü burada rezervasyon yapılmaz | – |

### Sunucu oluşturulamayan konum
Konumun bağlantısı sunucu oluşturamıyorsa (hesabın yetkisi yok ya da lisans salt okunur: `cloneFromImage`)
konum ve yalnızca orada satılan paketler sipariş ve bayi sayfalarında sunulmaz, uygunluk ve teklif "yer yok" der,
sipariş eskisi gibi `409 PROVISIONING_NOT_SUPPORTED` ile reddedilir. Yönetici katalogda konumun kartında ve paketin
"Satılabilir" sütununda nedenini görür; içgörü `PACKAGE_UNSELLABLE` bunu da sayar. `GET /api/catalog` konumu ve paketleri
`capabilities.create: false` ile vermeyi sürdürür: oradaki sunucuların boyut değiştirme ekranı onları kullanır.

### Kapasitede ayrılmış sunucu
Ayrılmış bir sunucu, havuzun **satışa açılan** birimlerinden `ceil(vCPU × CPU oranı)` vCPU ve
`ceil(bellek × RAM oranı)` MB tutar; böylece fiziksel donanımdan bire bir yer kaplar. Disk olduğu gibi sayılır. Oranlar
iki ondalıklıdır; çarpım yüzdeliklerle yapılıp yukarı yuvarlanır (10 × 1,1 = 11) ve PostgreSQL `numeric` ile aynı
sonucu verir. Örnek: CPU oranı 4, RAM oranı 1 olan havuzda 2 vCPU / 4 GB ayrılmış sunucu 8 vCPU ve 4096 MB tutar.

Aynı ağırlık her yerde kullanılır: havuzun "rezerve" toplamı, sipariş sayfasındaki uygunluk ve fiyat teklifi
(`capacityAvailable`), siparişin kendisi, boyut büyütme (yalnızca artış ağırlıklanır; disk değil), başarısız bir
büyütmenin yeniden denenmesi, personelin tahmin (`POOL_FORECAST`) ve satılamayan paket (`PACKAGE_UNSELLABLE`)
uyarıları ve ayrılmış paketin satılabilir adedi. `GET /api/admin/pools` kapasitesinde `reserved` ağırlıklı
birimlerdedir; `capacity.dedicated` ayrılmış sunucuların kendi boyutlarının (ağırlıksız) toplamıdır ve katalog
sayfasında "Ayrılmış sunucular (kendi boyutuyla)" satırı olarak yalnızca bilgi içindir, ayrıca düşülmez.
**Müşteri ve bayi kotaları ham boyutla** sayılır.

### Müşteri ne görür, ne zaman
- **Sipariş sayfası:** Ayarlar'da "türleri sipariş sayfasında göster" açıksa ve satışta birden fazla tür varsa her tür
  için bir seçenek, türün açıklaması ve ayrılmış ise "Ayrılmış" etiketiyle konumun sözü (`reserved` ya da
  `unshared`) görünür. Konumda o türün paketi yoksa uyarı çıkar. Fiyat teklifi `type: { key, guarantee }` döner
  (`shared` ya da `dedicated`: sınıf, söz değil).
- **Sunucu listesi ve ayrıntısı:** `GET /servers` ve `GET /servers/:id`, `typeKey`, `typeNameTr`, `typeNameEn`,
  `typeIcon`, `guarantee` ve `guaranteePending` döner. Tür, sunucular birden fazla türdeyse ya da biri söz taşıyorsa
  rozet olarak yazılır; listede türe göre süzülür.
- **`guarantee` ne zaman dolar:** ayrılmış değilse hep `null`. Ayrılmış ve platform vCenter ya da Hyper-V değilse hemen
  `unshared`. Ayrılmış ve platform vCenter ya da Hyper-V ise **yalnızca ayırma onaylandıktan sonra** `reserved`:
  vCenter'da geri okunup doğrulandığında, Hyper-V'de ayırmayı yapan çağrı başarıyla bittiğinde
  (`servers.reserved_at` dolar).
- **Onay bekleyen sunucu:** o ana kadar `guarantee` `null`, `guaranteePending` `true` olur; panel türü gösterir,
  "bu sunucunun ayırması henüz doğrulanmadı" der ve söz yazmaz. Yeniden kurulum, boyut değişikliği, geri dönüş ve
  geri yükleme `reserved_at` değerini işlemin başında siler; onay yeniden gelene kadar sunucu bekleyen durumdadır.
- **Personel:** sunucu listesinde "Tür" sütunu ve türe göre süzme; CSV'de `type` ve `guarantee` (`pending`: onay
  bekliyor); paket listesinde tür sütunu, süzgeci ve CSV'de `type`.

### Ayırma yapılamazsa
vCenter'da ayırma bir kez yeniden yazılıp tekrar okunduğunda hâlâ eksikse işlem `RESERVATION_NOT_APPLIED` ile biter;
yeniden denenmez ve hiçbir şey geri alınmaz. Oluşturma ve yeniden kurulumda sunucu açılmaz (`error`); boyut
değişikliği, geri dönüş ve geri yüklemede VM zaten değişmiştir ve sunucu çalışıyorsa yeniden açılır. Davranış
farkları: [provisioning.md](provisioning.md#ayrılmış-sunucunun-ayırması). Personel panosunda "işlem kararınızı
bekliyor" uyarısı çıkar.

### Bilinen sınırlar
- **Panel dışında yapılan değişiklik algılanmaz.** Rezervasyon vCenter'da elle düşürülür ya da kaldırılırsa, Hyper-V'de
  işlemci ayarı değiştirilirse uzlaştırma bunu karşılaştırmaz; kontrol yalnızca kopya, boyut değişikliği, geri dönüş
  ve geri yüklemeden sonra çalışır. Müşteri arada "ayrılmıştır" görmeye devam eder.
- **`unshared` keşfe dayanır ve yalnızca CPU ile belleğe bakar.** Host, çekirdek ve bellek sayıları son keşiften
  gelir; depolama oranına bakılmaz. "Başka havuzla paylaşma", aynı bağlantı kimliği ve aynı `compute_moref` aranarak
  bulunur: aynı donanıma iki ayrı bağlantıdan (örneğin hem tek başına hem vCenter üzerinden, ya da iki ayrı vCenter
  kaydıyla) ulaşan havuzlar birbirini paylaşıyor sayılmaz.
- **Aynı işlemci kaynağındaki paylaşımlı havuzlar hâlâ birbirini görmez.** Aynı `compute_moref`'e bakan iki havuzun
  her biri kapasitenin tamamını satışa açar; bu eski bir açıktır ve ayrılmış tür bunu kapatmaz. `unshared` bu yüzden
  paylaşılan işlemci kaynağında hiç satılmaz; vCenter ve Hyper-V'de satılır ama havuzlar yine yalnızca kendi
  sunucularını sayar.
- **Emekli (pasif) türdeki sunucuyu müşteri, boyut değiştirme penceresinden büyütemez:** pencere paketleri müşteri
  kataloğundan okur ve pasif türün paketi orada yoktur. API, sunucunun kendi türündeki etkin bir paket verilirse
  isteği kabul eder.
- **VPS'ten VDS'e boyut değiştirmeyle geçilmez** (`TYPE_CHANGE_NOT_SUPPORTED`); yeni sunucu sipariş edilir.
- **Sonraki başarılı işlem uyarıyı siler.** `RESERVATION_NOT_APPLIED` uyarısı, sunucuda ondan sonra herhangi bir
  işlem (örneğin bir güç işlemi) başarıyla bitince kalkar. Ayırma o işlemle onaylanmış olmaz; sunucu bekleyen
  durumda kalabilir.
- **Eski sürüme dönüldüğünde** ayrılmış sunucular ağırlıksız sayılır (eski sürüm ham boyutu toplar) ve ayırma yeniden
  uygulanmaz. Yeniden yükseltilince sayım düzelir; ayırma kendiliğinden yazılmaz, yeni bir boyut değişikliği ya da
  yeniden kurulumla yazılır.
- **Hyper-V'de denetim noktasına dönüşten sonra** ayırma yeniden uygulanmaz ve okunmaz: sunucu "doğrulanmadı"
  durumunda kalır ([hyperv.md](hyperv.md#ayrılmış-sunucular)).
- **Kapsam dışı:** ek diskler (diske hiçbir ayırma yapılmaz) ve sanal veri merkezleri; ayrıca işlemci sabitleme, NUMA,
  hugepages, Proxmox `cpuunits` / balloon, host yerleşimi, herkese açık fiyat sayfası ve oyun ya da bare-metal
  özellikleri.

### Denenmeyenler
- **Gerçek bir vCenter denenmedi.** Rezervasyonun kopyada ve boyut değişikliğinde yazılması, geri okunup onarılması
  `vcsim` ve sahte adaptörle sınandı. `vcsim`'in kopyalaması rezervasyonu (`CpuAllocation`, `MemoryAllocation`) yeni
  VM'e taşımaz; bu yüzden kopyadan sonraki durum gerçek bir vCenter'da görülmedi.
- **Gerçek bir Hyper-V hostu denenmedi.** `Set-VMProcessor -Reserve 100` çağrısının parametreleri Microsoft'un
  belgelediği kümelerle karşılaştırıldı ve betiğin metni sınandı; host üzerinde çalıştırılmadı.
- Diğer platformlarda VM'e bir şey yazılmaz; orada yalnızca kapasite sayımı ve söz hesabı (API testleri) sınandı.

## Para
- Tutarlar PostgreSQL'de `numeric` türünde saklanır ve API'de ondalık metin olarak taşınır.
- Özel kaynak fiyatı SQL içinde `numeric` ile hesaplanır; ikilik kayan nokta (float) kullanılmaz.
  Örnek: 3 vCPU × 5,00 + 6 GB × 2,00 + 70 GB × 0,10 = **34,00**; bu değer test edildi.
- Arayüz tutarı seçilen dile göre biçimlendirir. Örnek: Türkçe `€12,10`, İngilizce `€12.10`.
- Faturalama, vergi ve ödeme: [billing.md](billing.md), [payments.md](payments.md).

## IP havuzları
- **Tanım:** her IP havuzu bir kaynak havuzuna bağlıdır ve şunları içerir: IPv4 alt ağı (CIDR),
  ağ geçidi, DNS sunucuları, kullanılacak aralık ve hariç tutulan adresler.
- **Veritabanı kısıtları:** ağ geçidi ve aralık alt ağın içinde olmalı, aralığın başı sonundan büyük
  olamaz ve ağ geçidi aralığın içinde olamaz (`IP_OUTSIDE_SUBNET`).
- **Çakışma:** aynı kaynak havuzundaki aralıklar çakışamaz (`RANGE_OVERLAPS`). Bu kontrol bir kilit
  altında yapılır; aynı anda gelen üç istekten yalnızca biri kaydedilir (test edildi).
- **Atama:** adres, sunucu oluşturulurken aynı işlemde ayrılır. Havuzda IPv6 öneki varsa sunucuya `::10`'dan
  başlayarak ilk boş IPv6 adresi de verilir. Ayrıntılar: [ip-management.md](ip-management.md).

## Kotalar ve projeler
- **Kota sırası:** kullanıcıya özel kota varsa o uygulanır; yoksa varsayılan kota, kullanıcının rolünün sınırlarıyla
  birlikte (docs/auth.md, Rol sınırları). Boş bırakılan bir sınır sınırsızdır. Sınırlar: sunucu sayısı, vCPU, RAM
  ve disk.
- **Proje kotası:** personel (`catalog.manage`) bir projeye kendi kotasını verebilir: Katalog → Kotalar → "Kota
  ata" → kapsam alanında proje adı ya da sahibinin e-postası yazılır (`PUT /api/admin/quotas/projects/:id`,
  kaldırma `DELETE`; ikisi de denetim kaydına `catalog.quota_set` / `catalog.quota_removed` olarak yazılır).
  - Proje kotası, **o projeye verilen siparişlerde** sahibinin kotasının (kullanıcıya özel ya da varsayılan + rol)
    **yerine geçer** ve yalnızca o projenin sunucularını sayar. Sahibinin kotasından dar da geniş de olabilir; bu
    yüzden onu sahibi değil personel tanımlar.
  - Proje dışındaki (ya da kendi kotası olmayan projedeki) siparişler hesabın kotasına tabidir ve hesabın **bütün**
    sunucuları sayılır (kotası olan projedekiler de). Proje açmak tek başına kotayı büyütmez.
  - Aşıldığında sipariş, boyut büyütme ve ek disk `409 PROJECT_QUOTA_EXCEEDED` ile reddedilir (alanlar hangi
    sınırın aşıldığını söyler: `servers`, `vcpu`, `memoryMb`, `diskGb`); hesabın kotasında kod eskisi gibi
    `QUOTA_EXCEEDED`'dir. Aynı anda gelen iki sipariş, iki boyut büyütme ya da iki ek disk son yeri birlikte alamaz
    (hepsi sahibin satırı kilitliyken sayar). Kabul edilmiş ama henüz bitmemiş bir boyut büyütme, büyüyeceği
    boyutla kullanıma sayılır (tekliflerde ve listelerde de öyle görünür); başarısız olursa yeri geri döner.
  - Sunucunun projesi yalnızca siparişte seçilir, sonradan değiştirilemez. Proje silinirse kotası da silinir;
    sunucuları projesiz kalır ve hesabın kotasına sayılır. Aynı adla açılan yeni proje kotasız başlar.
  - Kotalar listesi kullanıcı ve proje satırlarında her sınırın yanında **kullanılanı** gösterir ("3 / 5").
- **Müşteri ne görür:** Hesabım → Projeler, kendi kotası olan projede sınırları ve kullanımı yazar. Sipariş
  özeti, siparişin sayılacağı kotayı (seçilen projenin kotası ya da "Kotanız") **bu sunucuyla birlikte varacağı
  durumla** gösterir; aşılan sınır kırmızıdır, hangi kotanın aşıldığı yazılır ve "Sunucu oluştur" kapanır. Paket
  listesindeki "kotanızı aşıyor" gerekçesi de seçilen projeye göre hesaplanır.
- **Fiyat teklifi:** teklif (`POST /api/catalog/quote`) kotanın kime ait olduğunu (`scope`: `project` / `account`),
  sınırları, bugünkü kullanımı ve yeni sunucunun hangi sınırları aşacağını döner. Kullanım, silinmemiş
  sunuculardan hesaplanır (sanal veri merkezindekiler sayılmaz).
- **Denenmeyen:** proje kotası gerçek bir hipervizörde sunucu kurarak denenmedi; testler siparişin kabul ya da
  reddedildiği ana kadar gider (`apps/api/test/integration/project-quota.test.mjs`, hipervizörsüz bir konumla).
- **Projeler:** projeler sahibine aittir. Sorgular sahipliği kendisi kontrol eder; başka bir kullanıcının
  proje kimliğini bilmek ona erişim sağlamaz (`404`).

## Müşteri kataloğu ve fiyat teklifi
- **`GET /api/catalog`:** yalnızca etkin paketleri, etkin havuzların adını, konumunu ve özel kaynak
  kuralını, ve imajları döndürür. Fazla tahsis oranları, ayrılan paylar ve VMware nesne kimlikleri
  müşteriye gösterilmez. Etkin türler (`types`), `showTypes`, paketin ve özel kuralın `typeKey`'i ve konumun
  `guarantee`'si de gelir; pasif türün paketi ve kuralı gelmez, ayrılmış paketin `poolIds` listesinde yalnızca sözün
  tutulduğu konumlar bulunur.
- **`POST /api/catalog/quote`:** paketi veya özel yapılandırmayı sunucuda doğrular ve fiyatlar; kotayı
  ve kapasiteyi kontrol eder.
- **Sunucu oluşturma:** [provisioning.md](provisioning.md).

## Konum bakım modu, trafik kotası, kişisel imajlar
- **Konum durumu:** bir konum `active`, `maintenance` ya da `hidden` olabilir. Bakımdaki (ve gizli) konum yeni
  sunucu almaz; içindeki sunucular çalışmaya devam eder. Müşteri sipariş sayfasında durumu görür.
- **Trafik kotası:** paket ya da havuz aylık bir trafik hakkı (GB) taşıyabilir. Worker her sunucunun giriş ve çıkış
  trafiğini güne yazar; kotası olan sunucunun sahibi %80 ve %100'de ayda birer kez uyarılır. Kota dolunca ne olacağı
  Ayarlar → Sunucular'dadır: yalnızca haber ver ya da hızı sınırla (varsayılan 10 Mbit/sn; kota yeniden karşılanınca
  kalkar). **Sayım yalnızca VMware ve Proxmox VE'de** vardır; **hız sınırlama yalnızca VMware'de**, dağıtık sanal
  anahtardaki portlarda çalışır. Diğer platformlarda sayaç sıfır kalır, kota hiçbir zaman dolmaz.
- **Kişisel imajlar (yalnız VMware):** müşteri bir sunucusunu o anki diskiyle imaj olarak kaydeder (vCenter'da yanına
  bir şablon çıkarılır), sonra ondan yeni sunucu sipariş eder ya da sunucusunu ondan yeniden kurar. İmajı başka kimse
  görmez. Diğer altı platformda adaptör bu işlemi desteklemez.
- **Herkese açık durum sayfası** (`/status`, ayarlardan kapatılabilir): oturum açmadan görülür. Panelin parçalarının
  (panel, veritabanı, kuyruk, otomasyon, sanallaştırma) ve her konumun durumunu, geçmiş günlerin çalışma oranını ve
  olayları gösterir; bağlantı adı, host ya da müşteri sayısı göstermez. Yanıt 15 saniye önbellekte tutulur. Yetkili
  personel bir **olay** (incident) açar: başlık, etki (küçük, büyük ya da bakım), etkilenen parçalar ve bir ilk
  güncelleme; çözülene kadar güncelleme yazar (inceleniyor, bulundu, izleniyor, çözüldü). Açık bir büyük olay genel
  durumu "kesinti", diğerleri "aksama" yapar. Çözülen olaylar yedi gün daha görünür.
