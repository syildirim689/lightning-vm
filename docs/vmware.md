# ESXi / vCenter bağlantısı ve envanter

## Mimari
```
Tarayıcı ─▶ Caddy ─▶ API (NestJS) ──token──▶ vmware (Go + govmomi) ──TLS──▶ ESXi / vCenter (/sdk)
                        │
                        └─ PostgreSQL: bağlantılar (şifreli parola) + son keşfedilen envanter
```
- **`services/vmware`:** küçük, durumsuz bir Go servisi.
  - Yayımlanmış portu yok. Yalnızca API, `secrets/vmware.token` içindeki ortak token ile çağırabilir.
  - İstek gövdelerini loglamaz; logda kimlik bilgisi bulunmadığı test edildi.
  - Kökü olmayan (`scratch`) imajda uid 1000 ile ve salt okunur dosya sistemiyle çalışır.
- **Tarayıcı:** ESXi/vCenter yönetim ağına hiçbir zaman doğrudan erişmez.
- **Okuma ve yazma:** keşif yalnızca okur. Sanal makine oluşturma, güç ve diğer yazma işlemleri
  [provisioning.md](provisioning.md) içinde anlatılır; sunucu oluşturma vCenter ister.

## Kullanılan API
- **vSphere Web Services API (SOAP, `/sdk`):** govmomi ile kullanılır. Hem ESXi'de hem vCenter'da
  vardır. Keşfin tamamı bu API ile yapılır.
- **vCenter Automation REST API (`/api`):** yalnızca vCenter'da vardır. Bu aşamada kullanılmaz.
  Bağlantı vCenter ise `operations.automationApi = true` olur; standalone ESXi'ye bu API'nin
  çağrıları hiçbir zaman gönderilmez.
- **Ürün türü:** `about.apiType` alanından okunur. `VirtualCenter` → vCenter, `HostAgent` → ESXi.

## Keşfedilenler
- **Ürün:** ad, sürüm, build, API sürümü, vCenter instance UUID.
- **Lisans:** sürüm (edition) ve kullanım. Lisans anahtarları ne döndürülür ne saklanır.
- **Yetkiler:** servis hesabının kök klasördeki yetkileri (`HasPrivilegeOnEntity`) ve bunlardan
  çıkan desteklenen işlemler: envanter, VM oluşturma, şablondan kopyalama (yalnızca vCenter), güç,
  kaynak değiştirme, silme, snapshot, konsol.
- **Hostlar:** donanım UUID, CPU (çekirdek, iş parçacığı, MHz), bellek, bağlantı/güç/bakım durumu,
  sürüm, yönetildiği vCenter.
- **Datastore'lar:** kapasite, boş alan, henüz yazılmamış (uncommitted, thin) alan, erişilebilirlik.
- **Ağlar:** standart port group'lar (VLAN host yapılandırmasından) ve dağıtık port group'lar
  (VLAN dvPortgroup ayarından).
- **Hesaplama kaynakları:** kümeler ve tek hostlu kaynaklar, efektif CPU/bellek.
- **Sanal makineler:** ad, UUID, güç durumu, host, vCPU, RAM, şablon olup olmadığı, disk kullanımı.

**Fiziksel kapasite:** host ve datastore toplamları olarak gösterilir. Thin disklerde
"tahsis edilmiş" alan şöyle hesaplanır: kapasite − boş + henüz yazılmamış alan. Yönetim payı,
satışa açılan ve rezerve kapasite 8. aşamada (kaynak havuzları) gelecek.

## Sürüm uyumluluğu
Adaptör, bağlandığı sunucunun API sürümünü kullanır: `/sdk/vimServiceVersions.xml` okunur
(`UseServiceVersion`). Sunucu bu bilgiyi yayımlamıyorsa govmomi'nin varsayılanına düşülür. Yönetici, bağlantı
eklerken veya sonradan bir API sürümünü elle sabitleyebilir (6.0 – 9.0). Elle seçim yalnızca algılanan
sürümün altına inebilir; kaydedilirken bağlantı yeni ayarla yeniden taranır, böylece yanlış seçim hemen reddedilir.

Keşif, sürümden şu sonuçları çıkarır (`services/vmware/compat.go`):

| Algılanan | Şablondan oluşturma | Misafir kişiselleştirme | Not |
|---|---|---|---|
| vCenter 7.0 U3 ve üstü (8.x, 9.x) | var | yerleşik cloud-init (`CustomizationCloudinitPrep`) | şablonda VMware Tools 11.3+ ve cloud-init 21.3+ |
| vCenter 6.0 – 7.0 U2 | var | guestinfo (`guestinfo.metadata` / `guestinfo.userdata`, base64) | şablonda cloud-init 21.3+ ve VMware datasource |
| Tek başına ESXi | var (imaj diskinin kopyası, [provisioning.md](provisioning.md#tek-başına-esxi)) | guestinfo | şablon yok: imaj panelden indirilir |
| Ücretsiz ESXi | yok | — | API salt okunur |

Uyarılar:
- **7.0 öncesi:** üretici desteği dışında; kullandığımız govmomi kütüphanesi de resmî olarak 7.0+ destekliyor.
- **6.7 ve 7.0:** genel desteği bitmiş sürüm.
- **vCenter 9:** kimlik federasyonu kullanan hesaplarla parola girişi engelli. vsphere.local veya LDAP/AD
  servis hesabı kullanın.

Kişiselleştirme yöntemi bağlantı başına "otomatik", "yerleşik cloud-init" veya "guestinfo" olarak
seçilir. "Yerleşik cloud-init" yalnızca destekleyen sürümlerde seçilebilir.

Diğer sürüm farkları:
- **Konsol:** 7.0+ `AcquireTicket` yanıtındaki hazır adresi kullanır; daha eski sürümlerde adres
  `wss://host:port/ticket/...` olarak kurulur.
- **Performans:** canlı metrikler `PerformanceManager`'ın 20 saniyelik gerçek zamanlı aralığından okunur.
  Bu veriyi VM'in bulunduğu host tutar, bu yüzden vCenter'da da tek başına ESXi'de de çalışır.

Bu tablo Broadcom'un API başvurusu ve KB 311864 temel alınarak hazırlandı ve govmomi simülatörüyle
test edildi. Gerçek 6.x, 7.x, 8.x veya 9.x vCenter ile henüz denenmedi.

## Ücretsiz ESXi lisansı
Ücretsiz vSphere Hypervisor lisansında VMware API'si salt okunurdur. Lisans sürümü `esxBasic` ise
veya adında "Hypervisor" geçiyorsa `writeApi = restricted` olur ve yazma gerektiren tüm işlemler
"desteklenmiyor" görünür.

Bu tespit lisans bilgisine dayalı bir **çıkarımdır**. Kesin doğrulama gerçek bir yazma işlemiyle,
gerçek donanımda yapılmalıdır (aşağıdaki kabul testlerine bakın). Lisans okunamazsa sonuç `unknown` olur.

## Ağda arama (keşif)
Yönetim → VMware sayfasındaki **Ağda ESXi / vCenter ara** bölümü IP bloklarını tarar.
- **Ne yazılır:** tek adres (`10.0.0.5`), CIDR blok (`10.0.0.0/24`, en fazla `/20`), aralık
  (`10.0.0.10-10.0.0.60` veya kısaca `10.0.0.10-60`), joker (`10.0.1.*`) ya da tek IPv6 adresi. Satır,
  virgül veya boşlukla ayrılır; toplam 4096 adres. Alanın altında taranacak adres sayısı anında görünür,
  okunamayan parça adıyla gösterilir. IPv6 blokları taranmaz.
- **Öneriler:** var olan bağlantıların ve vCenter hostlarının bulunduğu /24 bloklar ile son taramalar tek
  tıkla eklenir.
- **Ne sorulur:** adaptör her adrese TCP ile bağlanır, TLS sertifikasını yalnızca okur ve `/sdk` üzerinden
  herkese açık `RetrieveServiceContent` çağrısını yapar (ürün, sürüm, derleme, instance UUID). **Kullanıcı
  adı veya parola gönderilmez.** PTR kaydı varsa ad olarak gösterilir.
- **Adres güvenliği:** tarama da bağlantılarla aynı `netGuard` kontrolünden geçer. Loopback, bağlantı-yerel
  (metadata) ve panelin kendi ağları taranmaz; sonuçta "güvenlik nedeniyle taranmadı" sayısı görünür.
  `VMWARE_ALLOW_NETWORKS` ile izin verilebilir.
- **Akış:** API adresleri 64'lük parçalar halinde adaptöre gönderir (parça içinde 32 paralel, adres başına
  1,5 sn); ilerleme her parçada kaydedilir, tarama durdurulabilir. Aynı anda tek tarama çalışır
  (`SCAN_RUNNING`); yeniden başlatmada yarım kalan tarama `SCAN_INTERRUPTED` olarak kapanır. Son 20 tarama
  saklanır.
- **Sonuçlar:** her vSphere adresi için durum: **Bağlı** (bağlantının adresi, PTR adı, sertifika adı veya
  instance UUID'si eşleşir), **vCenter üzerinden** (ESXi, bağlı bir vCenter'ın envanterinde aynı adla var;
  ayrıca eklemek `HOSTS_ALREADY_MANAGED` verir), **Yeni** veya **Yoksayıldı**. vSphere olmayan HTTPS
  servisleri ayrı sayılır. Sertifika sistemin güvendiği bir CA ile doğrulanıyor mu, kendinden imzalı mı,
  30 gün içinde mi bitiyor gösterilir.
- **Bağlantı ekle:** form taramadan dolar: ad (PTR'den), adres (sertifikanın güvenildiği ad, yoksa taramanın ulaştığı IP), port, ürüne göre kullanıcı adı (`root` /
  `administrator@vsphere.local`). Sertifika güvenilirse sistem CA'ları, değilse taramada görülen parmak izi
  sabitlemeye hazır gelir; form, parmak izini sunucunun kendisinde okuma komutunu (ESXi: `rui.crt`,
  vCenter: `vecs-cli`) gösterir ve test edilmeden kaydetmez.
- **Otomatik tarama:** aynı bloklar günlük veya haftalık taranabilir. Daha önceki hiçbir taramada görülmemiş,
  bağlı olmayan ve yoksayılmamış bir ESXi/vCenter çıkarsa `admin.vmware_found` bildirimi gider
  (`vmware.manage` yetkisi olanlara). Zamanlayıcı 15 dakikada bir bakar, Redis kilidiyle tek API örneğinde
  çalışır.
- **Yetki:** taramayı `vmware.manage` başlatır ve ayarlar; `vmware.view` sonuçları görür.

## Sanal makine ayrıntıları

Sunucu sayfasındaki **Sanal makine ayrıntıları** bölümü adaptörün `POST /v1/vm/details` çağrısından gelir (API: `GET /servers/:id/details`, 20 sn önbellek). Tek okumada:

- Kimlik: instance ve BIOS UUID, donanım sürümü, BIOS/UEFI, Güvenli Önyükleme, son açılış, çalışma süresi, anlık görüntü sayısı, depolama (kullanılan / ayrılan).
- İşlemci ve bellek: soket × çekirdek, sıcak ekleme, rezervasyon / sınır / pay, anlık kullanım, balon ve takas.
- Ağ kartları: bağdaştırıcı (vmxnet3, e1000e…), MAC ve kimin verdiği, bağlı mı, açılışta bağlanır mı, dağıtık port numarası, port grubu, anahtar, VLAN (standart anahtarda hostun port grubundan), konuğun o MAC üzerinde bildirdiği adresler.
- Diskler: boyut, ince / kalın, mod, denetleyici yuvası (örn. `SCSI 0:1`, pvscsi), veri deposu ve dosya.
- CD sürücüleri, VMware Tools (durum, sürüm), konuğun ağ görünümü (ana makine adı, adresler, ağ geçidi, DNS, alan adı).
- Yerleşim: host, küme, kaynak havuzu, klasör, veri depoları, .vmx yolu.

Müşteri altyapı adlarını (host, küme, veri deposu, port grubu, anahtar, VLAN, dosya yolları) görmez; bunlar `servers.view_all` yetkili personele gelir. Ekran ayrıca dikkat gerektirenleri listeler (Tools çalışmıyor/eski, geri alınan bellek, disk birleştirme, bağlı olmayan kart, çok anlık görüntü, takılı ISO) ve tüm sayfayı metin olarak kopyalar. Hiçbir şey değiştirilmez.

## Aynı hostun iki kez sayılmaması
- Her host, donanım UUID'si (`summary.hardware.uuid`) ile tanınır. Bu değer veritabanında tekildir
  (`vmware_hosts_hardware_uuid_key`).
- vCenter üzerinden keşfedilmiş bir host ayrıca standalone ESXi olarak eklenemez; bunun tersi de
  geçerlidir. Bağlantı `409 HOSTS_ALREADY_MANAGED` ile reddedilir ve çakışan bağlantı adı gösterilir.
  Eşzamanlı isteklerde de bu kuralı veritabanındaki tekil indeks garanti eder.
- Aynı vCenter farklı bir adresle tekrar eklenemez (instance UUID tekil; `CONNECTION_EXISTS`).
- Bir vCenter'a bağlı bir ESXi doğrudan eklenirse uyarı verilir (`HOST_MANAGED_BY_VCENTER`).

Bilinen sınır: bazı sunucular aynı veya sıfır BIOS UUID'si raporlar. Böyle iki farklı host
birbiriyle çakışır; bu gerçek donanımda kontrol edilmelidir.

## TLS
Sertifika doğrulaması hiçbir modda kapatılmaz:

| Mod | Anlamı |
|---|---|
| `system` (varsayılan) | Sistem CA'ları ve ad doğrulaması |
| `ca` | Sistem CA'larına eklenen özel CA (örneğin vCenter VMCA kökü); ad doğrulaması devam eder |
| `pinned` | Yalnızca SHA-256 parmak izi kaydedilmiş olan tam sertifika kabul edilir |

Sertifika güvenilir değilse (`TLS_UNTRUSTED` veya `TLS_HOSTNAME_MISMATCH`):
- Panel sunulan sertifikayı gösterir: konu, veren, bitiş tarihi, adlar ve SHA-256 parmak izi.
- Yönetici parmak izini sunucunun kendisinde doğrulayıp **açıkça** sabitler. ESXi'de:
  ```sh
  openssl x509 -in /etc/vmware/ssl/rui.crt -noout -fingerprint -sha256
  ```
- Sertifika sonradan değişirse `TLS_PIN_MISMATCH` döner; yeni parmak izi kendiliğinden kabul edilmez.

**Kendi kodumuzdaki önlem:** govmomi kendi `tls.Dial` fonksiyonunu kullanıyordu; bu, adres
kontrolünü ve istek zaman aşımını atlıyordu. Adaptör bu fonksiyonu, adres kontrolünden geçen
kendi bağlantı fonksiyonuyla değiştirir (simülatör testleriyle bulundu ve doğrulandı).

## Adres güvenliği (SSRF)
Yalnızca yöneticiler (ve kurulum sırasında yönetici oturumu) bağlantı ekleyip test edebilir.
Adaptör, adı bir kez çözer, **her** IP'yi kontrol eder ve kontrol ettiği IP'ye bağlanır.

Varsayılan olarak engellenenler:
- loopback;
- link-local, bulut metadata servisi dahil (`169.254.169.254`);
- `0.0.0.0` ve multicast;
- adaptörün kendi Docker ağları (PostgreSQL, Redis ve API buradadır).

Ayarlar:
- `VMWARE_ALLOW_NETWORKS=10.20.0.0/16,...`: bu ağlar yukarıdaki kuralların önüne geçer.
  Örneğin simülatör ağı yalnızca test dosyasında bu yolla açılır.
- `VMWARE_DENY_NETWORKS=...`: ek olarak engellenecek ağlar.

Engellenen bir adres `ENDPOINT_BLOCKED` döner. Ağ seviyesinde ek önlem olarak, platform sunucusunun
yalnızca yönetim ağına çıkabilmesi önerilir.

## Servis hesabı ve önerilen yetkiler
Platform için ayrı bir hesap açın (örneğin vCenter'da `lightning@vsphere.local`) ve ona yalnızca
gereken yetkileri içeren bir rol verin. Keşif şu yetkileri kontrol eder:
- **Envanter:** `System.View`, `System.Read`
- **VM oluşturma ve silme:** `VirtualMachine.Inventory.Create` / `.Delete`
- **Güç:** `VirtualMachine.Interact.PowerOn` / `PowerOff` / `Reset`
- **Konsol:** `VirtualMachine.Interact.ConsoleInteract`
- **Yapılandırma:** `VirtualMachine.Config.CPUCount` / `Memory` / `AddNewDisk`
- **Şablondan kopyalama ve snapshot:** `VirtualMachine.Provisioning.Clone`,
  `VirtualMachine.State.CreateSnapshot`
- **Kaynaklar:** `Datastore.AllocateSpace`, `Network.Assign`, `Resource.AssignVMToPool`

Panel her bağlantı için hangi işlemlerin yetki ve lisansa göre mümkün olduğunu gösterir.

## Kimlik bilgilerinin saklanması ve anahtar yönetimi
- **Şifreleme:** VMware parolası AES-256-GCM ile şifrelenir. Bağlantı kimliği ek doğrulama verisi
  (AAD) olarak kullanılır, bu yüzden şifreli metin başka bir satıra taşınırsa çözülmez.
- **Anahtarın yeri:** anahtar veritabanında değil `secrets/master.key` dosyasındadır
  (uid 1000, izin 400). Bu dosya Compose secret olarak yalnızca API container'ına bağlanır.
- **Görünürlük:** parola tarayıcıya hiçbir zaman geri gönderilmez, API yanıtlarında yer almaz ve
  loglanmaz. Lisans anahtarları da saklanmaz.
- **Yedek:** `sh scripts/install.sh backup` veritabanını ve bu anahtarı tek bir arşivde, ayrı bir
  anahtarla (`secrets/backup.key`) şifreli olarak saklar (docs/operations.md). Koruma artık
  `backup.key`'in ayrı tutulmasına dayanır: onu yedeklerle aynı yere koymayın. `master.key` olmadan
  veritabanı geri yüklenebilir, ama kayıtlı VMware parolaları çözülemez (`SECRET_KEY_UNAVAILABLE`);
  her bağlantının parolası yeniden girilmelidir.
- **Kurtarma:** `secrets/master.key` dosyasını aynı izinlerle geri koyun ve API'yi yeniden başlatın:
  ```sh
  sudo docker compose up -d api
  ```
- **Dokunulmazlık:** kurulum betiği var olan anahtarı asla değiştirmez. Anahtar rotasyonu henüz yok.

## Ayrılmış sunucular
Tipi `dedicated` olan sunucu vCenter'da `reserved` sözünü taşır: CPU ve belleği hipervizörde ayrılır. Tür kavramı ve
diğer platformlar: [catalog.md](catalog.md#sunucu-türleri); işlem akışı, hata ve yeniden deneme davranışı:
[provisioning.md](provisioning.md#ayrılmış-sunucunun-ayırması); alanlar: [adapter-contract.md](adapter-contract.md).

- **Ne yazılır:** VM'in `CpuAllocation.Reservation` değeri `cpuReservationMhz` olur; bellek için `MemoryAllocation.Reservation`
  belleğin tamamıdır ve `MemoryReservationLockedToMax` açılır. Hepsi, boyutla aynı yapılandırma belirtiminde (spec)
  gider: vCenter, belleğe sığmayan bir bellek rezervasyonunu reddeder, bu yüzden küçültme ve küçülen rezervasyon tek
  değişikliktir. `reserve` verilip `cpuReservationMhz` verilmezse adaptör `INVALID_REQUEST` ile, VM'e dokunmadan
  reddeder.
- **CPU değeri:** worker `cpuReservationMhz`'i vCPU sayısı × konumun hostlarının en yavaş saat hızı olarak hesaplar
  (`vmware_hosts.cpu_mhz`; hostlar havuzun `compute_moref`'üne bağlı olanlardır). Bu bir çekirdek sabitleme değildir:
  vCenter'a "şu kadar MHz ayır" denir. Hız keşifte okunmamışsa işlem `INVENTORY_STALE` ile durur; bağlantıyı yeniden
  keşfedin.
- **Okuyup doğrulama:** kopyadan, boyut değişikliğinden, anlık görüntüye dönüşten ve yedekten geri yüklemeden sonra
  worker `/v1/vm/details` ile `cpu.reservationMhz` ve `memory.reservationMb` değerlerini okur; ikisi de istenenden az
  değilse sunucu açılır. Eksikse aynı boyut ayırmayla bir kez daha yazılıp yeniden okunur; hâlâ eksikse işlem
  `RESERVATION_NOT_APPLIED` ile biter.
- **Panel dışı değişiklik algılanmaz:** vSphere Client'tan rezervasyonu düşürmek ya da kaldırmak uzlaştırmada görünmez;
  müşteri bir sonraki kontrole kadar "ayrılmıştır" görür.
- **Tek başına ESXi:** bu bağlantıdan sunucu oluşturulmadığı için (klonlama vCenter ister) ayırma alanları hiç
  gönderilmez.

## Test ortamı: simülatör
```sh
sudo docker compose -f compose.yaml -f compose.simulator.yaml up -d --build --wait
```
- Bu komut govmomi'nin simulator paketiyle (vcsim'in motoru) simüle bir vCenter (`vcsim-vcenter`,
  2 host) ve simüle bir ESXi (`vcsim-esxi`) başlatır. Bunlar yalıtılmış bir ağda çalışır.
- Bu ortamda görünen hostlar, datastore'lar, VM'ler ve kapasite **simülasyondur**; gerçek altyapı
  değildir.
- Simülatörün kimlik bilgileri dosyada yazılıdır ve yalnızca test içindir.
- Simülatörler govmomi'nin gömülü sertifikasını kullanır; ikisi aynı sertifikayı sunar.
- Simülatörün kopyalaması şablonun yalnızca boyutunu ve ek yapılandırmasını taşır; **CPU ve bellek rezervasyonunu
  taşımaz.** Ayrılmış sunucu için Go testleri kopya belirtimini (`TestReservationSpec`) ve boyut değişikliğinden sonraki
  rezervasyonu (`TestResizeReappliesTheReservation`, simülatör bunu uygular) sınar; kopyadan sonra gerçek bir vCenter'ın
  ne gösterdiği sınanmadı.

Testler (hepsi simülatöre karşı):
- `services/vmware`, `go test ./...`: TLS reddi ve sertifikanın gösterilmesi, sabitleme ve
  sabitleme uyuşmazlığı, adres engeli, hatalı giriş, ESXi/vCenter ayrımı, küme ve hostlar,
  servis token'ı.
- `apps/api`, `npm run test:integration` (`vmware.test.mjs`, `VCSIM_*` ve `VMWARE_SERVICE_URL`
  gerekir): doğrulama, şifreli saklama, envanter, aynı vCenter'ın ve aynı hostun ikinci kez
  eklenememesi, yenileme hatasının kaydedilmesi, yalnızca yönetici erişimi, denetim kayıtları.
- `apps/web`, `npm run test:e2e` (`E2E_VCSIM_HOST`): sihirbazda sertifikanın sabitlenip bağlantının
  kurulması, keşif, yönetim sayfasında kapasite, yenileme ve adı yazarak onaylanan kaldırma.

## Gerçek ortam kabul testleri (henüz yapılmadı)
Simülatör gerçek donanım doğrulamasının yerine geçmez. Gerçek bir test ortamında şunlar denenmeli:
1. ESXi 7.x ve 8.x'e standalone bağlantı: ürün, sürüm, lisans ve envanter doğru mu?
2. vCenter 7.x/8.x bağlantısı: kümeler, dağıtık port group VLAN'ları ve VM sayısı doğru mu?
3. Kendinden imzalı ESXi sertifikası: reddediliyor mu? Parmak izi ESXi'deki `rui.crt` ile
   eşleşiyor mu? Sabitlemeden sonra bağlanıyor mu?
4. vCenter VMCA kök sertifikasıyla `ca` modu ve ad doğrulaması çalışıyor mu?
5. Sertifika yenilendikten sonra `TLS_PIN_MISMATCH` geliyor mu?
6. Ücretsiz lisanslı ESXi'de `writeApi = restricted` görünüyor mu? Gerçek bir yazma denemesi
   `RestrictedVersion` hatası veriyor mu?
7. vCenter'a bağlı bir hostu ayrıca standalone eklemek reddediliyor mu (`HOSTS_ALREADY_MANAGED`)?
8. Yalnızca okuma yetkili bir hesapla yazma işlemleri "desteklenmiyor" görünüyor mu?
9. Yanlış parola `INVALID_LOGIN` veriyor mu, ve hesap kilitleme politikası tetiklenmeden mi?
10. Yüzlerce VM'li bir vCenter'da keşif süresi ve yanıt boyutu kabul edilebilir mi?
    (Envanter şu an sayfalanmadan tek yanıtta geliyor.)
11. Platform sunucusundan yönetim ağına güvenlik duvarı kuralları; adres engelinin üretim ağında
    yanlış bir engellemeye yol açmadığı.
12. Ayrılmış tür, gerçek vCenter: kopyadan sonra VM'in CPU ve bellek rezervasyonu istenen değerde mi (vSphere
    Client'ta Resource Allocation)? Boyutu büyütüp küçültünce rezervasyon boyutu izliyor mu? Rezervasyonu elle
    düşürülmüş bir VM'de boyut değişikliği ya da anlık görüntüye dönüş onu onarıyor mu? Başka bir sunucunun ayırması
    sığmayan bir hostta açılış nasıl bitiyor?
13. Müşterinin kopyası (başka bir sunucudan kopyalama): ayrılmış bir sunucudan paylaşımlı bir sipariş için çıkarılan
    kopya, kaynağın rezervasyonunu taşıyor mu? Kodda böyle bir temizlik yoktur; bu denenmedi.
