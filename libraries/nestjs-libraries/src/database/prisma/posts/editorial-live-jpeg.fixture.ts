// Synthetic test data only. No runtime caller.
import sharp from 'sharp';
export function makeLiveJpegFixture(width = 1152, height = 768) {
 return sharp({create:{width,height,channels:3,background:'#123456'}}).jpeg().toBuffer();
}
