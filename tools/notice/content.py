# 八份通知書的文字。中文以原範本的意思為準（外勞→移工、句子修順），外文逐句對應中文。
#
# 每一段是 (中文, 外文)。欄位寫成 {{名稱}}，跟 buildNoticeFields 給的一樣。
# 原範本各自的事實（罰款金額、電話、車行或宿舍）照各自原本的寫，不互相統一。

NAT_ZH = {"th": "泰國", "vi": "越南", "ph": "菲律賓", "id": "印尼"}

# ── 共用的中文句子 ──────────────────────────────────────────
def zh_out_round(nat):
    return ("貴公司移工 {{人數}} 名：{{姓名}}（{{英文名}}），已確定搭乘 {{班機日期民國}} {{班機代碼}} 班機，"
            "{{班機起飛時間}} 由{{出發機場}}起飛，{{班機抵達時間}} 抵達" + NAT_ZH[nat] + "{{目的地}}。"
            "本公司將於 {{接機時間}} 左右派專車至貴公司接送該名移工至機場，敬請通知該移工儘早準備，等待專車到達。")

def zh_out_single(nat, pickup_place):
    return ("貴公司移工 {{人數}} 名：{{姓名}}（{{英文名}}），預計 {{班機日期民國}} 搭乘 {{班機代碼}} 班機返回"
            + NAT_ZH[nat] + "{{目的地}}，{{班機起飛時間}} 由{{出發機場}}起飛，{{班機抵達時間}} 抵達。"
            "預計在 {{接機時間}} " + pickup_place + "，請通知該移工儘早準備。")

ZH_BACK = ("回程機位為 {{回程班機日期民國}} {{回程班機代碼}} 班機，{{回程班機起飛時間}} 由{{目的地}}起飛，"
           "{{回程班機抵達時間}} 抵達台灣。請於起飛前 2 小時至{{目的地}}機場航空公司櫃台報到。")
ZH_BACK_PICKUP = ("回台後會有專車至機場接您回工廠，請將司機給您的名牌在再次入境台灣時配戴在身上，以便司機接人。謝謝合作！")

def zh_fee_round(nat):
    return "此次返回" + NAT_ZH[nat] + "的費用由移工本人負擔，明細如下：機票＋來回接送費 NT$ {{機票費含接送}}。"

ZH_DEADLINE = "最後開票日為 {{開票期限}} 前"

# ── 各國 ────────────────────────────────────────────────────
TEXT = {
"th-round": {
  "out": (zh_out_round("th"),
          "1. พนักงานของบริษัท {{人數}} ท่าน ชื่อ {{英文名}} กำหนดเดินทางกลับประเทศไทยวันที่ {{班機日期日}} เดือน {{班機日期月}} ปี {{班機日期年}} "
          "โดยสายการบิน {{班機代碼}} เครื่องออกจากสนามบิน{{出發機場原文}} เวลา {{班機起飛時間}} น. ถึง{{目的地原文}} เวลา {{班機抵達時間}} น. "
          "ในวันเดินทาง เวลาประมาณ {{接機時間}} บริษัทจะจัดรถไปรับคุณที่บริษัทเพื่อไปส่งที่สนามบิน ขอให้คุณเตรียมตัวให้พร้อมและรอรถมารับ"),
  "back": (ZH_BACK + "抵達{{目的地}}機場後，請依機票上的日期確認回台機位，以免機位被取消；回到家後，"
           "須攜帶護照、身分證、公司名稱與地址、機票等文件，到當地勞工單位報到。",
           "2. กำหนดเดินทางกลับไต้หวันวันที่ {{回程班機日期日}} เดือน {{回程班機日期月}} ปี {{回程班機日期年}} โดยสายการบิน {{回程班機代碼}} "
           "เครื่องออกจาก{{目的地原文}} เวลา {{回程班機起飛時間}} น. ถึงไต้หวันเวลา {{回程班機抵達時間}} น. "
           "กรุณาไปรายงานตัวที่เคาน์เตอร์สายการบิน สนามบิน{{目的地原文}} ก่อนเครื่องออก 2 ชั่วโมง "
           "เมื่อถึงสนามบิน{{目的地原文}}แล้ว ต้องไปยืนยันที่นั่งขากลับไต้หวันตามวันที่ระบุในตั๋ว เพื่อป้องกันไม่ให้ที่นั่งถูกยกเลิก "
           "และเมื่อถึงบ้านแล้ว ต้องไปแจ้งรายงานตัวที่สำนักงานแรงงานอำเภอหรือจังหวัด พร้อมเอกสาร: "
           "หนังสือเดินทาง ใบกาม่า บัตรประชาชน ชื่อและที่อยู่บริษัท ตั๋วเครื่องบิน"),
  "fee": (zh_fee_round("th"),
          "3. ค่าใช้จ่ายในการเดินทางกลับประเทศไทยครั้งนี้ คุณต้องรับผิดชอบเอง รายละเอียดดังนี้: "
          "ค่าตั๋วเครื่องบิน + ค่ารถรับส่งไป-กลับ NT$ {{機票費含接送}}"),
  "bag": ("行李不能超過 {{行李限重}} KG，超過部份罰美金 140 元，須自行負擔。",
          "หมายเหตุ: กระเป๋าเดินทางน้ำหนักต้องไม่เกิน {{行李限重}} กิโลกรัม ส่วนที่เกินจะถูกปรับ 140 ดอลลาร์สหรัฐ ซึ่งคุณต้องรับผิดชอบเอง"),
  "deadline": (ZH_DEADLINE, "วันสุดท้ายของการออกตั๋ว: ก่อน {{開票期限}}"),
},
"th-single": {
  "out": (zh_out_single("th", "至宿舍接人"),
          "1. พนักงานของบริษัท {{人數}} ท่าน คุณ {{英文名}} กำหนดเดินทางกลับประเทศไทยวันที่ {{班機日期日}} เดือน {{班機日期月}} ปี {{班機日期年}} "
          "สายการบิน {{班機代碼}} เครื่องออกจากสนามบิน{{出發機場原文}} เวลา {{班機起飛時間}} น. ถึง{{目的地原文}} เวลา {{班機抵達時間}} น. "
          "ในวันเดินทาง จะมีรถของบริษัทมารับคุณที่หอพัก เวลาประมาณ {{接機時間}} ขอให้คุณเตรียมตัวให้พร้อมรอรถมารับ"),
  "fee": ("此次返國的機票費（含接送）為 NT$ {{機票費含接送}}。",
          "2. ค่าตั๋วเครื่องบิน (รวมค่ารถรับส่ง) สำหรับการเดินทางกลับครั้งนี้ NT$ {{機票費含接送}}"),
  "bag": ("行李不能超過 {{行李限重}} KG，超過部份罰美金 140 元，須自行負擔。",
          "หมายเหตุ: กระเป๋าเดินทางน้ำหนักต้องไม่เกิน {{行李限重}} กิโลกรัม ส่วนที่เกินจะถูกปรับ 140 ดอลลาร์สหรัฐ ซึ่งคุณต้องรับผิดชอบเอง"),
  "deadline": (ZH_DEADLINE, "วันสุดท้ายของการออกตั๋ว: ก่อน {{開票期限}}"),
},
"vi-round": {
  "out": (zh_out_round("vi"),
          "1. Lao động {{英文名}} ({{人數}} người) của Quý công ty đã xác định sẽ đáp chuyến bay {{班機代碼}} ngày {{班機日期日}} tháng {{班機日期月}} năm {{班機日期年}}, "
          "cất cánh tại sân bay {{出發機場原文}} lúc {{班機起飛時間}} và hạ cánh tại {{目的地原文}} – Việt Nam lúc {{班機抵達時間}}. "
          "Vào khoảng {{接機時間}}, công ty chúng tôi sẽ cho xe đến Quý công ty đưa lao động ra sân bay, "
          "kính mong Quý công ty thông báo để lao động chuẩn bị hành trang trước khi xe đến đón."),
  "back": (ZH_BACK + ZH_BACK_PICKUP,
           "2. Chuyến bay quay lại Đài Loan là chuyến {{回程班機代碼}} ngày {{回程班機日期日}} tháng {{回程班機日期月}} năm {{回程班機日期年}}, "
           "cất cánh từ {{目的地原文}} lúc {{回程班機起飛時間}} và đến Đài Loan lúc {{回程班機抵達時間}}. "
           "Vui lòng có mặt tại quầy làm thủ tục của hãng hàng không ở sân bay {{目的地原文}} trước giờ bay 2 tiếng. "
           "Sau khi trở lại Đài Loan, sẽ có xe đến sân bay đón bạn về công ty. Khi nhập cảnh Đài Loan, "
           "vui lòng đeo thẻ tên do tài xế đưa để tài xế dễ nhận ra bạn. Cảm ơn sự hợp tác của bạn!"),
  "fee": (zh_fee_round("vi") + "託運行李 1 件（上限 {{行李限重}} KG）＋手提 7 KG。",
          "3. Chi phí cho lần về nước này do bạn tự chi trả, chi tiết như sau: tiền vé máy bay + tiền xe đưa đón khứ hồi NT$ {{機票費含接送}}. "
          "Hành lý ký gửi: 1 kiện (tối đa {{行李限重}} kg) + xách tay 7 kg."),
  "bag": ("行李不能超過 {{行李限重}} KG，超過會被罰美金 140 元，須自行負擔。",
          "Chú ý: Hành lý không được vượt quá {{行李限重}} kg, nếu vượt quá sẽ bị phạt 140 USD và bạn phải tự chi trả."),
  "deadline": (ZH_DEADLINE, "Hạn chót xuất vé: trước {{開票期限}}"),
},
"vi-single": {
  "out": (zh_out_single("vi", "接移工至車行"),
          "1. {{人數}} lao động của Quý công ty là {{英文名}} dự định ngày {{班機日期日}} tháng {{班機日期月}} năm {{班機日期年}} sẽ đáp chuyến bay {{班機代碼}} về {{目的地原文}}, "
          "cất cánh tại sân bay {{出發機場原文}} lúc {{班機起飛時間}}, hạ cánh lúc {{班機抵達時間}}. "
          "Dự kiến vào lúc {{接機時間}} sẽ đón lao động đến nhà xe, mong lao động sớm chuẩn bị."),
  "fee": ("此次返國的機票費（含接送）為 NT$ {{機票費含接送}}。",
          "2. Vé máy bay (bao gồm phí đưa đón) cho lần về nước này: NT$ {{機票費含接送}}."),
  "bag": ("行李不能超過 {{行李限重}} KG，超過會被罰美金 140 元，須自行負擔。",
          "Chú ý: Hành lý không được vượt quá {{行李限重}} kg, nếu vượt quá sẽ bị phạt 140 USD và bạn phải tự chi trả."),
  "deadline": (ZH_DEADLINE, "Hạn chót xuất vé: trước {{開票期限}}"),
},
"ph-round": {
  "out": (zh_out_round("ph"),
          "1. {{人數}} employee of your company, {{英文名}}, has confirmed flight {{班機代碼}} on {{班機日期年}}/{{班機日期月}}/{{班機日期日}}, "
          "departing {{出發機場原文}} at {{班機起飛時間}} and arriving in {{目的地原文}} at {{班機抵達時間}}. "
          "We will send a car to your company at around {{接機時間}} to take the worker to the airport. "
          "Please inform the worker to get ready early and wait for the car."),
  "back": (ZH_BACK + ZH_BACK_PICKUP,
           "2. The return flight is {{回程班機代碼}} on {{回程班機日期年}}/{{回程班機日期月}}/{{回程班機日期日}}, "
           "departing {{目的地原文}} at {{回程班機起飛時間}} and arriving in Taiwan at {{回程班機抵達時間}}. "
           "Please check in at the airline counter at {{目的地原文}} Airport at least 2 hours before departure. "
           "After returning to Taiwan, a car will pick you up at the airport and take you back to the factory. "
           "When you re-enter Taiwan, please wear the name tag given by the driver so that the driver can find you. "
           "Thank you for your cooperation!"),
  "fee": (zh_fee_round("ph"),
          "3. The cost of this trip home is to be paid by the worker. Details: air ticket + round-trip airport transfer NT$ {{機票費含接送}}."),
  "bag": ("行李不能超過 {{行李限重}} KG，超過部份罰美金 140 元，須自行負擔。",
          "P.S. Luggage must not exceed {{行李限重}} kg. Excess baggage will be fined USD 140, to be paid by the worker."),
  "deadline": (ZH_DEADLINE, "Ticketing deadline: before {{開票期限}}"),
},
"ph-single": {
  "out": (zh_out_single("ph", "至宿舍接人"),
          "1. {{人數}} employee of your company, {{英文名}}, is scheduled to fly to {{目的地原文}} on {{班機日期年}}/{{班機日期月}}/{{班機日期日}} on flight {{班機代碼}}, "
          "departing {{出發機場原文}} at {{班機起飛時間}} and arriving at {{班機抵達時間}}. "
          "We expect to pick up the worker at the dormitory at {{接機時間}}. Please get ready as soon as possible."),
  "fee": ("此次返國的機票費為 NT$ {{機票費含接送}}。",
          "2. Air ticket fee for this trip home: NT$ {{機票費含接送}}."),
  "bag": ("行李不能超過 {{行李限重}} KG，超過會被罰美金 140 元，須自行負擔。",
          "P.S. Luggage must not exceed {{行李限重}} kg. Excess baggage will be fined USD 140, to be paid by the worker."),
  "contact": ("車行電話：04-22262327，傳真：04-23055597",
              "Shuttle service tel: 04-22262327, fax: 04-23055597"),
  "deadline": (ZH_DEADLINE, "Ticketing deadline: before {{開票期限}}"),
},
"id-round": {
  "out": (zh_out_round("id"),
          "1. {{人數}} orang pekerja perusahaan Anda atas nama {{英文名}} sudah dipastikan naik pesawat {{班機代碼}} pada tanggal {{班機日期日}}-{{班機日期月}}-{{班機日期年}}, "
          "berangkat dari bandara {{出發機場原文}} pukul {{班機起飛時間}} dan tiba di {{目的地原文}}, Indonesia pukul {{班機抵達時間}}. "
          "Sekitar {{接機時間}} kami akan mengirim mobil ke perusahaan Anda untuk mengantar PMI tersebut ke bandara. "
          "Mohon beri tahu PMI yang bersangkutan agar bersiap lebih awal dan menunggu mobil jemputan."),
  "back": (ZH_BACK + ZH_BACK_PICKUP,
           "2. Jadwal kembali ke Taiwan: pesawat {{回程班機代碼}} tanggal {{回程班機日期日}}-{{回程班機日期月}}-{{回程班機日期年}}, "
           "berangkat dari {{目的地原文}} pukul {{回程班機起飛時間}} dan tiba di Taiwan pukul {{回程班機抵達時間}}. "
           "Mohon sudah tiba di bandara {{目的地原文}} dan melapor ke konter maskapai 2 jam sebelum keberangkatan. "
           "Setelah tiba di Taiwan, akan ada mobil jemputan di bandara untuk mengantar Anda kembali ke pabrik. "
           "Mohon memakai kartu nama yang diberikan oleh sopir saat masuk Taiwan agar sopir mudah mengenali Anda. "
           "Terima kasih atas kerja samanya!"),
  "fee": (zh_fee_round("id"),
          "3. Biaya kepulangan ini ditanggung oleh PMI yang bersangkutan, dengan rincian sebagai berikut: "
          "tiket pesawat + antar jemput pulang pergi NT$ {{機票費含接送}}."),
  "bag": ("行李不能超過 {{行李限重}} KG，超過會被罰美金 140 元，須自行負擔。",
          "PS: Berat koper tidak boleh melebihi {{行李限重}} kg. Jika melebihi akan didenda 140 USD dan harus ditanggung sendiri."),
  "deadline": (ZH_DEADLINE, "Batas akhir penerbitan tiket: sebelum {{開票期限}}"),
},
"id-single": {
  "out": (zh_out_single("id", "接移工至車行"),
          "1. Pekerja perusahaan Anda atas nama {{英文名}} dijadwalkan pada tanggal {{班機日期日}}-{{班機日期月}}-{{班機日期年}} naik pesawat {{班機代碼}} "
          "pulang ke {{目的地原文}}, Indonesia, berangkat dari bandara {{出發機場原文}} pukul {{班機起飛時間}} dan tiba pukul {{班機抵達時間}}. "
          "Perkiraan dijemput pukul {{接機時間}} dan diantar ke kantor angkutan. Mohon bersiap lebih awal."),
  "fee": ("此次返國的機票費（含接送）為 NT$ {{機票費含接送}}。",
          "2. Harga tiket pesawat (termasuk antar jemput) untuk kepulangan ini: NT$ {{機票費含接送}}."),
  "bag": ("行李不能超過 {{行李限重}} KG（長榮、華航為 23 KG），超過部份每公斤罰新台幣 600 元，須自行負擔。",
          "PS: Bagasi tidak boleh lebih dari {{行李限重}} kg (pesawat EVA Air dan China Airlines 23 kg). "
          "Kelebihan bagasi didenda NT$600 per kg dan ditanggung oleh PMI yang bersangkutan."),
  # 電話照原稿不改（中文和印尼文的傳真本來就不一樣，已提醒使用者）
  "contact": ("車行電話：04-22262327，傳真：04-23055597",
              "No. telp angkutan: 04-22262327, fax: 04-22210152"),
  "deadline": (ZH_DEADLINE, "Batas akhir penerbitan tiket: sebelum {{開票期限}}"),
},
}

# 摘要表
def summary_rows(key):
    nat, kind = key.split("-")
    rows = [("員工姓名", "{{姓名}}　{{英文名}}（{{人數}} 名）")]
    if kind == "round":
        rows += [("去程班機", "{{班機日期民國}}　{{班機代碼}}　{{班機起飛時間}}–{{班機抵達時間}}　{{出發機場}} → {{目的地}}"),
                 ("回程班機", "{{回程班機日期民國}}　{{回程班機代碼}}　{{回程班機起飛時間}}–{{回程班機抵達時間}}　{{目的地}} → 台灣")]
    else:
        rows += [("返國班機", "{{班機日期民國}}　{{班機代碼}}　{{班機起飛時間}}–{{班機抵達時間}}　{{出發機場}} → {{目的地}}")]
    rows += [("派車時間", "{{接機時間}}")]
    if kind == "round":
        rows += [("費用負擔", "機票＋來回接送費　由本人負擔　NT$ {{機票費含接送}}")]
    elif nat == "ph":
        rows += [("機票費", "NT$ {{機票費含接送}}")]
    else:
        rows += [("機票費", "含接送　NT$ {{機票費含接送}}")]
    return rows

SECTIONS = {
    "round": [("一、去程安排", "out"), ("二、回程安排", "back"), ("三、費用說明", "fee")],
    "single": [("一、返國安排", "out"), ("二、費用說明", "fee")],
}
