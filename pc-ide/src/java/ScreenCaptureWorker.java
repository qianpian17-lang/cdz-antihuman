import java.awt.Dimension;
import java.awt.Graphics2D;
import java.awt.Rectangle;
import java.awt.RenderingHints;
import java.awt.Robot;
import java.awt.Toolkit;
import java.awt.image.BufferedImage;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Iterator;
import javax.imageio.IIOImage;
import javax.imageio.ImageIO;
import javax.imageio.ImageWriteParam;
import javax.imageio.ImageWriter;
import javax.imageio.stream.ImageOutputStream;

public class ScreenCaptureWorker {
    public static void main(String[] args) throws Exception {
        Robot robot = new Robot();
        BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = reader.readLine()) != null) {
            line = line.trim();
            if ("QUIT".equals(line)) {
                break;
            }
            if (line.startsWith("CAPTURE ")) {
                String[] parts = line.split("\\s+");
                try {
                    int maxW = parts.length > 1 ? Math.max(16, Integer.parseInt(parts[1])) : 960;
                    int qual = parts.length > 2 ? Integer.parseInt(parts[2]) : 55;
                    Dimension screen = Toolkit.getDefaultToolkit().getScreenSize();
                    BufferedImage full = robot.createScreenCapture(new Rectangle(0, 0, screen.width, screen.height));

                    int targetW = Math.min(maxW, full.getWidth());
                    int targetH = Math.max(1, (int) Math.round(full.getHeight() * (targetW / (double) full.getWidth())));

                    BufferedImage scaled = new BufferedImage(targetW, targetH, BufferedImage.TYPE_INT_RGB);
                    Graphics2D g2d = scaled.createGraphics();
                    g2d.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
                    g2d.drawImage(full, 0, 0, targetW, targetH, null);
                    g2d.dispose();

                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    Iterator<ImageWriter> writers = ImageIO.getImageWritersByFormatName("jpeg");
                    ImageWriter writer = writers.next();
                    ImageWriteParam param = writer.getDefaultWriteParam();
                    param.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);
                    param.setCompressionQuality(Math.max(0.25f, Math.min(0.95f, qual / 100.0f)));
                    try (ImageOutputStream ios = ImageIO.createImageOutputStream(baos)) {
                        writer.setOutput(ios);
                        writer.write(null, new IIOImage(scaled, null, null), param);
                    }
                    writer.dispose();

                    String b64 = Base64.getEncoder().encodeToString(baos.toByteArray());
                    System.out.println("FRAME:" + targetW + ":" + targetH + ":" + b64);
                    System.out.flush();
                } catch (Exception ex) {
                    String msg = String.valueOf(ex.getMessage()).replaceAll("[\\r\\n]+", " ");
                    System.out.println("ERR:" + msg);
                    System.out.flush();
                }
            }
        }
    }
}
